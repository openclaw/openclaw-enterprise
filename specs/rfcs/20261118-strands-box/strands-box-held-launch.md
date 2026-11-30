---
rfc: index.md
---

# Hold protected startup until the trusted delivery is current

Companion to [RFC-20261118-strands-box](index.md).

## Problem and decision

A child that fails before Pod readiness can leave Worker waiting until the deadline. Let Compute
authenticate and inspect that startup early. Report pending or sanitized terminal failure.
Only Compute may release the exact child after verifying containment and delivery. Activation
still requires authenticated serving status, readiness, transport and routing.

Historically, [Kubernetes Compute](../../../apps/controller/src/drivers/compute/kubernetes/index.ts)
at `962a41087083053b585b477d4791f8aded6a9f4e` required
[one matching Ready Pod](../../../docs/reference/drivers/kubernetes-compute.md#sandbox-provisioning)
before reading [Harness status](../../../packages/contracts/src/drivers/sandbox/index.ts),
even though enrollment could run earlier. Box was absent. By `aef1e7a4b082652ba76bbace63380bb36424dea9`,
Compute could read unready Box status. Optional `enrollHarness` accepts Compute’s release callback
for a fresh startup. Delivery to every serving copy still needs qualification.

## CredentialProxy contract selection

[Credential Design 1.0](../20261124-credential-design-1-0/index.md) and
[Installation credential ownership](../20261124-credential-design-1-0/installation-credential-ownership.md)
govern contracts and delivery. Installation, Compute and Worker must use one typed Sandbox and
CredentialProxy pairing. Preserve selected legacy Git authority.

- Reject malformed, unsupported, incomplete or mismatched declarations and pairs before any
  module load or factory call. Never infer compatibility from name, ID or method. Never fall back.
- Validate the factory’s view and identifiers independently. A bad result means one factory call,
  zero caller provisioning or credential use. Refuse, clean up and record partial or uncertain effects.

## Ownership and release

This two-grant proposal adds a signed release. The [managed model proposal](https://github.com/openclaw/openclaw-enterprise/pull/7641)
keeps its binding private to the Box drivers. Neither the dedicated pilot nor that proposal
requires a shared release callback.

| Owner           | Responsibility                                                                                                                                                 |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OCC and IAM     | OCC owns metadata and Agent bindings. IAM admits credential use.                                                                                               |
| TokenService    | Commit Source values and versions, retain issuer keys and refresh grants, issue and renew credentials.                                                         |
| CredentialProxy | Commit policy. Deliver versions and withdrawals. Read every serving copy.                                                                                      |
| Compute         | Own revision Pods, storage, placement and lifecycle. Interpret startup status and sign release.                                                                |
| Sandbox         | Isolate processes and networks, enforce egress, hold the child, authenticate observation and release privately. The native Box parent enforces these controls. |
| Harness         | Own the released Agent and conversation. Credential owners resolve Sources.                                                                                    |

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    primaryColor: "#F3F4F6"
    primaryBorderColor: "#98A2AE"
    primaryTextColor: "#344054"
    lineColor: "#68798C"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    padding: 10
    rankSpacing: 28
---
flowchart TB
  Held["<b>Sandbox</b><br/>Contain and hold child"] -.->|authenticate startup| Read["<b>Compute</b><br/>Read held status"]
  Read -.->|terminal failure| Stop["Report sanitized failure"]
  Read -.->|pending| Check["<b>Compute</b><br/>Verify release conditions"]
  Check -.->|missing or stale| Wait["Keep child held"]
  Check -.->|all checks pass| Sign["<b>Compute</b><br/>Sign for this startup"]
  Sign -.->|release stale at use| Wait
  Sign -.->|verify current release| Run["<b>Sandbox</b><br/>Release bound child"]
  Run -.->|serving and ready| Active["<b>Compute</b><br/>Activate"]
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef blocked fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef trusted fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  class Read,Check,Sign,Active control
  class Stop,Wait blocked
  class Held,Run trusted
```

1. **Observe.** In Worker preparation, Compute scopes the read. Sandbox authenticates revision,
   target incarnation, process and fresh challenge. Compute checks diagnostics against that identity.
   Missing, forged, stale, foreign, ambiguous or unauthenticated status holds startup.
2. **Release.** CredentialProxy verifies committed TokenService versions and policy on the target and
   every applicable copy. All selected grants must name the same execution and recipient. The launcher
   acknowledges the reviewed projections. Compute checks tools, network, proxy and workload before
   signing. At use, Sandbox verifies the full identity and current authoritative versions.
   A transport bearer cannot release. If version 2 commits but delivery fails before the proxy
   learns it, unanimous version 1 still holds startup and invalidates the old signature. This
   stronger startup check leaves general deferred detection unchanged. Its wire format remains open.
3. **Maintain.** Lost authorization, revocation, expiry, replacement, companion loss, or an
   unreadable current version blocks release and use at the next check.
   - **First-release Git withdrawal (verified Stop and redeployment).** Stop applies to the whole
     Agent. Withdrawal becomes `pending` when OCC admits Stop, records stopped intent and queues
     reconciliation. HTTP 202 confirms admission only. Stop does not select a narrower Git scope.
     From admission, TokenService must refuse new issuance and renewal for **every grant** of the
     retiring execution, including model and Git. CredentialProxy must refuse new delivery to that
     execution, including late results from work already in progress. Worker must recover the same
     fence after a restart from the recorded intent and the original revision and execution bindings.
     Credentials already delivered can still be used while retirement is pending. A send authorized
     earlier can start or finish in that interval. The provider can apply a dispatched request later.
     Reconcile uncertain effects without replay.
   - **Confirm retirement.** For the original revision and execution, Compute must verify that the
     Pod and execution have terminated and the route is gone. CredentialProxy must verify withdrawal
     of every delivery, removal of all copies, and that no restart or late delivery can restore them.
     Keep withdrawal `pending` and block replacement if any evidence is missing or stale. While pending
     and at confirmation, report the last possible credential-use timestamp or `unknown` if unproved.
     Only after confirmation may OCE authorize the configuration change and admit a new revision
     with model access and narrower or no Git access. Stop grants no authority to deploy it.
   - **Live updates and stretch-goal in-place withdrawal.** Acknowledge delivery, policy changes,
     rotation, or future in-place live withdrawal (same running execution and conversation without
     Stop) only when every applicable serving copy reports and enforces the new version. Missing,
     stale, foreign, or ambiguous readback leaves delivery unconfirmed, and a rejected withdrawal
     remains incomplete. Under
     [RFC-0023](../0023-egress-proxy-credential-lifecycle/protocol.md#withdraw-and-recover), a send
     authorized before a live policy reduction can start after acknowledgment of that reduction.
     A retired execution cannot start a send after confirmed Stop.
4. **Recover.** After Worker or reply loss, check incarnation and delivery before adoption or
   release. A replacement rejects the old challenge, projections, acknowledgment, and release.
   Verify fresh installation and delivery before signing. Refuse stale copies, rollback to a
   pre-withdrawal revision, and any redeployment that would silently restore withdrawn Git access.
   Read back uncertain GitHub refs. Never replay unknown effects or bypass the proxy.

## Receiver profile for the split Pod

Where AppArmor blocks the [receiver](https://github.com/strands-agents/box/pull/482) mount,
we propose letting the installation operator select an exact preloaded profile through
`drivers.sandbox.configuration.kubernetes.receiverAppArmorProfile`. Direct launch has no receiver.
The operator can select the profile independently of model credentials. Historically, stock
Box ran Git on standalone Linux. In one Pod, even masking one proc file reproduced a private
`/proc` mount failure on the same host. In ordinary split Pod API-key mode, users can validate
and save a draft before supplying a key. Deployment requires Harness authentication and
Codex can read that key.

- Omission leaves the manifest and runtime default unchanged. Set `securityContext.appArmorProfile.type`
  to `Localhost` and `localhostProfile` to the exact name on `box-workload` only. Reject empty names,
  paths, inline policy, `Unconfined` and `RuntimeDefault`. Agents and workspaces cannot select.
- Fail startup if the node cannot enforce it. Never install or fall back. Pin the selection in
  revision preparation. Enforce identical policy on every eligible node. Give changed policy a
  new name and revision. Reusing a name hides drift.
- Test installed launch and each effective profile. Preserve seccomp, private user namespaces,
  proc masks, dropped capabilities, disabled privilege escalation and TLS. Verify the mount,
  child confinement and receiver exit after OCE Stop. Test omission and missing-profile refusal.
  Protected use also requires the receiver patch and authenticated descriptor handoff.

## Trust boundary

The native parent starts trampoline and Codex child in one Pod container. Qualify that boundary.
In the split Pod, NetworkPolicy covers the whole Pod. Neither it nor the receiver profile
distinguishes the file node from the sender. The file node must reach Gateway and fail to connect
to the live proxy.

Try ordinary file-node inputs, then provide proxy address, port and public CA. Never supply the
placeholder. An unknown listener leaves connectivity untested. HTTP refusal implies connection.
Record TCP, TLS handshakes, HTTP and authenticated provider effects separately.

Verify file edit, reconnect and readback. Bracket the attempt with authorized Box HTTPS.
Require a successful file-node control on the same port at another address. Repeat with new
processes and replacement containers.

For each case below, first verify workload access to an allowed credential-free test endpoint.
Use no provider credentials.

- **Existing socket.** Connect before enforcement. After enforcement, no fresh request may reach the endpoint on that socket.
- **Transferred socket.** Block passing a connected socket to the file node or prevent a fresh request reaching the endpoint.
- **Lost restriction.** Remove it while serving. Record in-flight completion. Any new file-node connection fails isolation. No fresh request may arrive. Restore enforcement and retest any socket opened during the lapse.

| Boundary            | Sandbox requirement                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process and network | Bind provenance, inherited state and challenge to the intended child. Qualify user, mount, PID and network namespaces, filesystem limits and seccomp. Isolate controls. Block loopback, direct DNS, direct upstream and raw-socket bypass.                                                                                                                 |
| Files and trust     | Pin live parent config and Policy. Refuse writable aliases. Give the child read-only access to the same pinned public CA object. A copy loses identity. Keep signing keys in trusted memory.                                                                                                                                                               |
| Credentials         | Parent owns vault and injector. Child gets reviewed file grants, public trust and placeholders without retrieval or release authority. Protect user secrets, GitHub App keys and installation tokens, model keys, PATs, issuer and broker material, private config, proxy controls, release authority, reusable ingress bearers and privileged identities. |
| Disclosure          | Block leaks through inherited descriptors, process inspection, file aliases, environment, arguments, mounts, shared state, home, temp, persistent volumes, Pod manifests, logs, output, auth and control endpoints, proxies and redirects.                                                                                                                 |

Apply [grant admission](strands-box-agent-policy.md#decision) before provisioning.
Release permits execution only. [Route and credential use](strands-box-agent-policy.md#policy-and-credential-boundary)
still need separate authorization.

## Acceptance Criteria

Extend maintained integration coverage through the real Agent.

| Criterion             | Required evidence                                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-0 — Selection (P0) | Exercise OCC Installation, installed package loader and Worker/Compute. Verify both selections, default legacy Git success and denial, one typed owner and all [selection checks](#credentialproxy-contract-selection), counts and cleanup.                                                                                                            |
| AC-1 — Observation    | Read pending and validated terminal status while unready. No activation. Reject forged, cross-revision, stale and replacement reports.                                                                                                                                                                                                                 |
| AC-2 — Release        | Prove [release through activation](#ownership-and-release). Commit before failed delivery. Hold on unanimous stale versions or one stale peer. Reject stale signatures at use and other startups’ authority. Match all selected grants (including both model and Git when paired) to one execution and recipient. Reconcile failures and lost replies. |
| AC-3 — Authority      | Verify native caller and child, provenance, binding, file identity, read-only CA and cleanup. Reject substitution, replacement, stale release, unintended inherited descriptors and writable aliases. Check both endpoints if transferring a descriptor.                                                                                               |
| AC-4 — Containment    | Probe the [boundary](#trust-boundary) with sentinels. Test Policy permit, deny and absence independently of OCE. Exercise [pilot criteria](strands-box-agent-policy.md#acceptance-criteria), including executable and port limits. Preserve OpenShell success, refusal, readiness and exposure withdrawal.                                             |
| AC-5 — Installation   | Complete the [clean ARM64 Helm journey](../../plans/20261118-strands-box.md#outcome-and-scope) and [installation checks](../../plans/20261118-strands-box.md#ordered-pull-requests) with reviewed source, images and independent provider readback.                                                                                                    |

## Delivery, alternatives, and open decisions

Submit Driver changes for human review. The v1 push-admission owners retain public startup,
status and release fields. Agree names with them. Keep Box internals in the pair. Joint registration,
callback, recipient, generic observation, release, delivery, independent review and qualification
remain open.

Direct launch avoids descriptor transfer. For the independently launched receiver, authenticate
both exact incarnations on the live connection with independent trust, or provision a preconnected
authenticated channel for that pair. Before transfer, reject substitute listeners, foreign first
connectors, stale or cross-run peers and unbound same-UID processes. UID, mode 0700, peer-claimed
digest, in-band nonce, PID or pidfd alone cannot authenticate the pair.
[Box #482](https://github.com/strands-agents/box/pull/482) checks UID only for this purpose.
Kubernetes bootstrap remains open. Qualify any future proxy Pod or stronger node isolation.

## Changelog

- 2026-11-18 — Propose a generic held-start observation and release boundary for RFC-20261118-strands-box.
- 2026-11-19 — Select the unqualified native Box parent experiment and make descriptor-transfer requirements conditional.
- 2026-11-30 — Define verified Stop, retirement confirmation, last-possible-use reporting, and rollback or redeployment refusal for first-release Git withdrawal.
