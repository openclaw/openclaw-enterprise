---
rfc: index.md
---

# Hold protected startup until the trusted delivery is current

Companion to [RFC-20261118-strands-box](index.md).

## Problem and decision

A child can fail before its Pod is Ready. Compute must authenticate held startup early so Worker
can report pending or sanitized terminal failure before timeout. Compute gates release after
verifying containment and current delivery of every staged Source. Activation also requires
authenticated serving status, readiness, transport, and routing.

At `962a41087083053b585b477d4791f8aded6a9f4e`,
[Kubernetes Compute](../../../apps/controller/src/drivers/compute/kubernetes/index.ts) needed
[one matching Ready Pod](../../../docs/reference/drivers/kubernetes-compute.md#sandbox-provisioning)
to read [Harness status](../../../packages/contracts/src/drivers/sandbox/index.ts). By
`aef1e7a4b082652ba76bbace63380bb36424dea9`, it could read unready Box status. Extend the staged
activation proposed in `#7641` from one model Source to model, GitHub App, and approved API Sources.

## CredentialProxy contract selection

[Credential Design 1.0](../20261124-credential-design-1-0/index.md) and
[Installation credential ownership](../20261124-credential-design-1-0/installation-credential-ownership.md)
govern contracts and delivery. Installation, Compute, and Worker must use one typed Sandbox and
CredentialProxy pairing while preserving selected legacy Git authority.

- Reject malformed, unsupported, incomplete, or mismatched declarations and pairs before any module
  load or factory call. Never infer compatibility from name, ID, or method, and never fall back.
- Validate the factory's view and identifiers independently. On mismatch, stop after one factory
  call with zero provisioning or credential use, clean up, and record uncertain effects.

## Ownership and release

These are requirements for the proposed pair. A projected copy alone cannot prove that the Source
is still current when Sandbox releases the child.

| Owner           | Responsibility                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| OCC and IAM     | Own Agent metadata, bindings, and admission. Authorize `credential_source:operate`, repository grants, and `agent:operate`. |
| Worker          | Recheck authority as the Driver starts each of the two startup writes.                                                      |
| TokenService    | Commit Source values and versions. Hold issuer keys and refresh grants. Issue and renew credentials unless blocked.         |
| CredentialProxy | Commit policy, deliver `-material` and `credsd://` updates, verify copies against TokenService, and confirm removal.        |
| Compute         | Own revision Pods, storage, placement, and lifecycle. Authenticate held status and gate activation and retirement.          |
| Sandbox         | Isolate processes and networks, pin listener TLS, verify binding and challenge, and hold the child until private release.   |
| Harness         | Own the Agent and conversation. Never read raw credentials or release authority.                                            |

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
    padding: 10
    rankSpacing: 28
---
flowchart TB
  Held["<b>Sandbox</b><br/>Pin TLS, stage -material,<br/>hold Box idle"] -.->|authenticate status| Read["<b>Compute</b><br/>prepareStagedHarness"]
  Read -.->|terminal failure| Stop["Report sanitized failure"]
  Read -.->|receipt matches; versions current or before deadline| Gate["<b>Worker & Compute</b><br/>Reauthorize & verify readiness"]
  Read -.->|missing, receipt mismatch, static drift or passed deadline| Wait["Keep child held"]
  Gate -.->|all checks pass| Sign["<b>Sandbox</b><br/>activateStagedHarness (-release)"]
  Sign -.->|stale challenge, static drift or passed deadline| Wait
  Sign -.->|consume challenge once| Run["<b>Outer launcher</b><br/>Start Box v0.3.3 + credsd://"]
  Run -.->|serving and ready| Active["<b>Compute</b><br/>Publish chat"]
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef blocked fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef trusted fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  class Read,Gate,Sign,Active control
  class Stop,Wait blocked
  class Held,Run trusted
```

1. **Stage (`provisionStagedHarness`).** Sandbox pins listener TLS to the Pod UID and verifies
   Pod-to-Deployment ownership. Worker checks Source authority and `agentGrants`, then calls
   CredentialProxy (`configureDeployment`) with a Source-bound TokenService resolver. Stage all
   Sources in the immutable Pod-owned `-material` Secret for the outer launcher alone.
2. **Observe (`prepareStagedHarness`).** With Box idle, the launcher reads `-material`, hashes
   `policy.dw` and `box.toml`, generates a fresh challenge, and reports
   `{ versions, challenge, configHash, policyHash, released: false }` over the pinned listener.
   CredentialProxy (`getDeploymentStatus`) checks `-material` and every copy against TokenService
   for every staged Source. Version drift returns `CREDENTIAL_SOURCE_VERSION_CHANGED`, even if
   all copies agree on the old version, except a GitHub App or OAuth version change before the
   staged token's deadline (step 3). Sandbox verifies the certificate and binding
   (`Pod UID + sandboxId/revisionId + configurationId + all Source IDs/versions + policyHash + configHash + fresh challenge`).
   Missing, forged, stale, foreign, or unauthenticated status holds startup.
3. **Release (`activateStagedHarness`).** Worker reauthorizes principals, `agentGrants`, and
   repository grants for all staged Sources. Compute requires Sandbox and CredentialProxy
   `ready` on the same `configurationId`. Sandbox rechecks peer, binding, and every Source
   version before writing the immutable Pod-owned `-release` ConfigMap. If TokenService committed
   a newer GitHub App or OAuth version after staging, release proceeds on the token in
   `-material`, current when CredentialProxy wrote it, until its deadline: its expiry, or the
   earlier expiry TokenService records for that GitHub App token after closing or shortening it.
   The deadline blocks only a new `-release` write; a `-release` written before it still starts
   Box when projected later. `credsd://` serves only an unexpired staged or `-refresh` token. A
   passed deadline, static Source drift, and a withdrawn Source block release. Box can thus start
   on a staged token TokenService would no longer issue: one it replaced, even after closing or
   shortening it, or an OAuth token whose grant is not failed, disconnected or awaiting
   reauthorization. Requests with it stay within its issued scope and fail once it expires or the
   provider revokes it. The transport bearer
   cannot release. The launcher verifies `-release`, consumes the challenge once, and starts Box.
   Compute publishes chat after authenticated Harness serving status, readiness, transport,
   and workspace-node enrollment all pass.

### Authorization at send

Worker can authorize a Driver call before target discovery or Kubernetes authentication, while Stop
or grant changes can arrive concurrently.

CredentialProxy uses a Worker callback when creating the initial `-material` Secret; Sandbox uses it
for the first `-release` ConfigMap. After discovery and SDK authentication, the callback rechecks
claim, revision, intent, and grants for all staged Sources. The Driver then runs synchronous
ownership, identity, and expiry checks and starts the request (Worker releases DB locks before
waiting). Source version and binding checks remain mandatory, except per step 3. Missing callbacks
or refusals send no write.

**A send can outlive the decision.** Kubernetes can finish either write after dispatch; on lost
replies, reconcile the exact write before retrying.

Order Box spawn with [Stop or withdrawal](#withdraw-with-stop) admission: if Stop/withdrawal is
admitted first, the launcher must never spawn Box (though it may validate `-release`, record
`released`, and start the credential bridge while the child waits). Independently, an already-sent
`-material` write must never deliver staged values to a retiring launcher after admission. If either
guarantee needs a durable block, verify it before admitting the request; delaying HTTP replies or
eventual cleanup is insufficient.

Other runtimes, running renewal PATCHes, and the split-Pod receiver interface are unchanged.

### Renew while running

Near expiry, Box requests a replacement GitHub App or OAuth token via `credsd://`
(`type = "token"`). The bridge uses a Unix socket (`CREDSD_SOCKET`) in the outer launcher.
TokenService authorizes the replacement under the [same scope](strands-box-agent-policy.md#stock-box-v033-route-and-github-rules).
Box refuses expired tokens without restarting. Static model keys stay fixed.

### Withdraw with Stop

OCC records withdrawal as `pending` immediately. The first admission of withdrawal or Stop
must durably block issuance, renewal, and delivery for **every grant of the retiring execution**.
TokenService, CredentialProxy, and the bridge must honor the same decision, including on late
completion. If they cannot share that decision atomically, require verified durable acknowledgment
of the block before confirming admission. HTTP `202` confirms admission only.

1. **While pending.** A valid cached token or static key can still start new requests. With Worker
   offline and before a separate Stop, test a cached send, attempted issuance, bridge renewal,
   and late delivery. Only the cached send may succeed. Check the [required model chat
   refusal](index.md#apis). Worker restores the block from persisted intent and execution bindings.
2. **Stop and verify.** Compute confirms the Pod, execution, and route are gone. CredentialProxy
   confirms removal of `-material`, `-release`, and every copy. A `404` or missing namespace alone
   is insufficient. Keep `pending` and block replacement if proof is missing or stale. Record last
   possible credential use or `unknown` while pending and at confirmation. Read back uncertain
   provider effects without replay.
3. **After confirmation.** Verify the old execution cannot send. Leave the Agent stopped unless the
   operator separately authorizes a new configuration and revision. Reject stale copies, rollback
   to a pre-withdrawal revision, and silent restoration.

After Worker or reply loss, adopt only the authenticated original Pod and release. A replacement
Pod or restarted launcher rejects the predecessor's challenge, projections, and `-release`.

### Driver-owned retirement and retained status

A `CredentialProxyDriver` that cannot detach staged bindings in place declares
`requiresRuntimeRetirementForWithdrawal: true`. Worker uses that Driver capability—never a
hardcoded implementation name—for staged retirement semantics:

- **Read retained status while pending.** A pending withdrawal of a staged non-model Source refuses
  active maintenance until retirement. Before that refusal, Worker can call the optional
  `ComputeDriver.observeCredentialDeployment(revision, signal)`. Compute verifies standalone v8
  admission, registered Proxy identity, Sandbox pairing, Namespace ownership, and `Active`
  Namespace phase, then returns the paired CredentialProxy's `getDeploymentStatus` (which enforces
  `requireDeployment`) for the revision's retained target and expected configuration. It never
  configures, refreshes, releases, or authorizes delivery, and refuses another Compute's revision.
  - `failed` records `failed_permanent` on the maintenance work with the returned code, matching an
    unblocked pass.
  - `ready`, `pending`, or `undefined` (absent or non-`Active` Namespace) keeps the pending
    withdrawal outcome.
  - Without `observeCredentialDeployment`, Worker skips the read.
  - Worker aborts and stops waiting at 5 seconds (racing the Driver promise against the deadline
    and claim signal), treats deadline expiry or transient errors as unavailable, and discards any
    late result, including a late `failed` status. Claim loss and `OwnershipFailure` are rethrown.
- **Automatic runtime retirement.** When `requiresRuntimeRetirementForWithdrawal: true`, a terminal
  `CredentialDeploymentFailedError` during first activation, recovery, or maintenance—or a first
  activation that a pending staged withdrawal stops, on retry exhaustion or at the convergence
  deadline—records failure (`CREDENTIAL_WITHDRAWN` for the stopped activation) and queues
  terminal-runtime retirement in the same `READ COMMITTED` transaction while holding the Namespace
  and Agent locks.
  - Stale-lease and exhausted-queued recovery (`PostgresWorkQueue.recoverStale`) enforces the same
    driver-configured boundary—including after a second lost lease or queued exhaustion—using a
    two-step `READ COMMITTED` transaction: acquire the work, Namespace, and Agent `FOR UPDATE`
    locks first, then read `occ.credential_withdrawals` in a subsequent statement so any
    withdrawal that committed during the lock wait is visible, fail `CREDENTIAL_WITHDRAWN`, and
    transfer terminal-runtime retirement atomically.
- **Atomic late-withdrawal settlement.** After Compute confirms Pod and credential removal, both
  retirement cleanup and explicit Agent Stop re-scan pending staged withdrawals under the Namespace
  and Agent locks using a Read Committed snapshot and record `revoked`
  (`WITHDRAWAL_REVISION_RETIRED`) before clearing the matching active revision pointer.

### Withdraw in place (stretch goal only)

On the same running execution, verify the reduced policy on every serving copy before acknowledging
withdrawal. Test the [RFC-0023](../0023-egress-proxy-credential-lifecycle/protocol.md#withdraw-and-recover)
case where a send authorized before the reduction starts after acknowledgment.

## Receiver profile for the split Pod

Direct stock launch has no receiver. If AppArmor blocks the
[receiver](https://github.com/strands-agents/box/pull/482) mount, an installation operator may set
`drivers.sandbox.configuration.kubernetes.receiverAppArmorProfile`. Omit it to keep defaults.

- Apply `type: Localhost` and the exact `localhostProfile` to `box-workload` only. Reject empty
  names, paths, inline policy, `Unconfined`, `RuntimeDefault`, and Agent or workspace selection.
- Fail startup if unenforced. Pin the profile per revision across identical nodes. Rename it on
  policy change. Qualify proc masks, seccomp, user namespaces, dropped capabilities, TLS, Stop
  exit, omission, and missing-profile refusal.

Protected split Pods also require the receiver patch and authenticated descriptor handoff.

## Trust boundary

Stock Box, the `credsd` bridge, and Codex share a container. The launcher and socket stay outside
Box's PID and mount namespaces. In a split Pod, NetworkPolicy covers both file node and sender.

Across replacements, verify file-node access to Gateway and denial at the live proxy. Supply
the proxy address, port, and public CA. Withhold the placeholder. Bracket with authorized Box
HTTPS and a same-port control. Record TCP, TLS, HTTP, and provider effects. Test sockets at an
allowed credential-free endpoint.

- **Existing socket.** Connections opened before enforcement carry zero fresh requests afterward.
- **Transferred socket.** Block passing a connected socket to the file node or block fresh requests
  over it.
- **Lost restriction.** Removing enforcement fails isolation on any new file-node connection.
  Restore enforcement and retest sockets opened during the lapse.

| Boundary            | Sandbox requirement                                                                                                                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process and network | Bind provenance and challenge to the child. Qualify user, mount, PID, and network namespaces, seccomp, and `CREDSD_SOCKET` isolation. Block loopback, direct DNS, direct upstream, and raw-socket bypass.            |
| Files and trust     | Pin live parent config (`box.toml`), `policy.dw`, and read-only public CA object (no writable aliases). Keep signing keys in trusted memory.                                                                         |
| Credentials         | Parent and outer `credsd` bridge hold vault and injector. Child gets placeholders and public trust only—never GitHub App keys, installation tokens, model keys, OAuth secrets, proxy controls, or release authority. |
| Disclosure          | Block leaks via inherited descriptors, `/proc`, file aliases, environment, arguments, mounts, shared state, volumes, Pod manifests, logs, output, auth/control endpoints, proxies, and redirects.                    |

Apply [grant admission](strands-box-agent-policy.md#decision) before provisioning. Release permits
execution only. [Route and credential use](strands-box-agent-policy.md#policy-and-credential-boundary)
require separate authorization.

## Acceptance Criteria

Extend maintained integration coverage through the real Agent.

For each startup write, change authority during SDK auth and verify the write never starts. Then
test three post-dispatch pauses: (1) delay initial `-material` delivery, (2) delay `-release`
delivery, and (3) pause the launcher after validating `-release` before spawning Box. Admit Stop or
withdrawal, then resume: verify the launcher receives no staged values after admission, the child
never starts, and any admission block took effect beforehand. With unchanged authority, verify
material delivery and Box startup succeed.

| Criterion             | Required evidence                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AC-0 — Selection (P0) | Exercise OCC Installation, package loader, and Worker/Compute. Verify legacy and v8 `standalone` selections, one typed owner, all [selection checks](#credentialproxy-contract-selection), counts, and cleanup.                                                                                                                                                                                          |
| AC-1 — Observation    | Read pending and validated terminal status while unready with zero activation. Reject forged, cross-revision, stale, and replacement reports.                                                                                                                                                                                                                                                            |
| AC-2 — Release        | Prove [staged release](#ownership-and-release) for every Source. Commit a version after observation and before release. Hold unseen static commits or a receipt that disagrees with `-material`; release a GitHub App or OAuth version change on the staged token before its deadline, not after. Reject stale releases. Verify send authorization, pre-dispatch refusal, and lost-reply reconciliation. |
| AC-3 — Authority      | Verify caller/child provenance, binding, file identity, read-only CA, `CREDSD_SOCKET` namespace isolation, and cleanup. Reject substitution, replacement, stale release, extra descriptors, and writable aliases.                                                                                                                                                                                        |
| AC-4 — Containment    | Probe the [boundary](#trust-boundary) with sentinels. Test Policy permit/deny/absence independently of OCE and exercise [pilot criteria](strands-box-agent-policy.md#acceptance-criteria). Preserve OpenShell.                                                                                                                                                                                           |
| AC-5 — Installation   | Complete the [clean ARM64 Helm journey](../../plans/20261118-strands-box.md#outcome-and-scope) and [ordered checks](../../plans/20261118-strands-box.md#ordered-pull-requests) with independent provider readback.                                                                                                                                                                                       |

## Delivery, alternatives, and open decisions

Submit Driver changes for human review. Align shared startup and status fields with v1
credential-push owners. Keep Box internals in the paired drivers.

Direct stock launch avoids descriptor transfer. In split Pods, authenticate both incarnations on
the connection using independent trust or a preconnected authenticated channel. Reject substitute
listeners, foreign connectors, stale peers, and unbound same-UID processes. UID, mode `0700`,
claimed digest, in-band nonce, PID, or pidfd alone are insufficient.
[Box #482](https://github.com/strands-agents/box/pull/482) checks UID only. Separately qualify
Kubernetes bootstrap hardening and any future proxy Pod.

## Changelog

- 2026-11-18 — Propose a generic held-start observation and release boundary for RFC-20261118-strands-box.
- 2026-11-19 — Select the unqualified native Box parent experiment and make descriptor-transfer requirements conditional.
- 2026-11-30 — Align with `#7641` staged activation across multi-Source revisions, stock Box `v0.3.3` `credsd://` renewal, and verified Stop-and-redeploy withdrawal.
- 2026-12-04 — Propose Worker authorization at send for the two initial staged Box writes.
- 2026-12-04 — Define `CredentialProxyDriver.requiresRuntimeRetirementForWithdrawal`, the 5-second bounded `ComputeDriver.observeCredentialDeployment` read, automatic retirement on failed credentials or withdrawal-blocked activation, and atomic Read Committed late-withdrawal settlement.
- 2026-12-05 — Require ordered launch and initial material delivery at Stop or withdrawal admission, with separate post-send acceptance checks.
- 2026-12-07 — Release a held child on its staged GitHub App or OAuth token until that token's deadline.
