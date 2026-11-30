---
rfc: index.md
---

# Hold protected startup until the trusted delivery is current

Companion to [RFC-20261118-strands-box](index.md).

## Problem and decision

A child that fails before Pod readiness can stall Worker until timeout. Compute must authenticate
and inspect held startup early, reporting pending or sanitized terminal failure. Only Compute may
release the child after verifying containment and current delivery of **all** staged Sources (model,
GitHub App, and any approved API Sources). Activation still requires authenticated serving status,
readiness, transport, and routing.

Historically, [Kubernetes Compute](../../../apps/controller/src/drivers/compute/kubernetes/index.ts)
at `962a41087083053b585b477d4791f8aded6a9f4e` required
[one matching Ready Pod](../../../docs/reference/drivers/kubernetes-compute.md#sandbox-provisioning)
before reading [Harness status](../../../packages/contracts/src/drivers/sandbox/index.ts). By
`aef1e7a4b082652ba76bbace63380bb36424dea9`, Compute could read unready Box status, and `#7641`
defined the staged activation handshake (`provisionStagedHarness`, `prepareStagedHarness`,
`activateStagedHarness`) for one model Source. This companion extends that handshake to multi-Source
revisions and defines how stock Box `v0.3.3` `credsd://` renewal coexists with Stop-and-redeploy
withdrawal.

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

Paired Box drivers extend `#7641`'s staged activation handshake to verify every staged Source version
(model, GitHub App, and any approved Connection Template API Source) for the same execution before
release.

| Owner           | Responsibility                                                                                                                          |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| OCC and IAM     | Own Agent metadata, bindings, and admission; authorize `credential_source:operate`, repository grants, and `agent:operate`.             |
| TokenService    | Commit Source values and versions, retain issuer keys and refresh grants, issue/renew credentials, and refuse fenced renewals.          |
| CredentialProxy | Commit policy, deliver `-material` and `credsd://` updates, verify serving copies against TokenService, and confirm removal on Stop.    |
| Compute         | Own revision Pods, storage, placement, and lifecycle; authenticate held status and gate staged activation and Stop retirement.          |
| Sandbox         | Isolate processes and networks, pin listener TLS, hold the child, verify binding/challenge, and release stock Box `v0.3.3` privately.   |
| Harness         | Own the released Agent and conversation; never read raw credentials or release authority.                                               |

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
  Read -.->|all versions & hashes match| Gate["<b>Worker & Compute</b><br/>Reauthorize & verify readiness"]
  Read -.->|missing or version skew| Wait["Keep child held"]
  Gate -.->|all checks pass| Sign["<b>Sandbox</b><br/>activateStagedHarness (-release)"]
  Sign -.->|challenge or version stale| Wait
  Sign -.->|consume challenge once| Run["<b>Outer launcher</b><br/>Start Box v0.3.3 + credsd://"]
  Run -.->|serving and ready| Active["<b>Compute</b><br/>Publish chat"]
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef blocked fill:#F7F1E5,stroke:#B3A078,color:#514532
  classDef trusted fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  class Read,Gate,Sign,Active control
  class Stop,Wait blocked
  class Held,Run trusted
```

1. **Stage (`provisionStagedHarness`).** Sandbox pins the listener TLS certificate to the Pod UID
   and verifies Pod-to-Deployment ownership. Worker checks Source authority and `agentGrants`, then
   calls CredentialProxy (`configureDeployment`) with a source-bound TokenService resolver to stage
   the immutable Pod-owned `-material` Secret (outer launcher only) for all selected Sources.
2. **Observe (`prepareStagedHarness`).** The outer launcher reads `-material`, hashes `policy.dw`
   and `box.toml`, generates a fresh challenge, and reports
   `{ versions, challenge, configHash, policyHash, released: false }` over the pinned listener with
   Box idle. CredentialProxy (`getDeploymentStatus`) checks `-material` and every copy against
   TokenService's current version for **every** staged Source (`CREDENTIAL_SOURCE_VERSION_CHANGED`
   on drift). Sandbox verifies the certificate and binding
   (`Pod UID + sandboxId/revisionId + configurationId + all Source IDs/versions + policyHash + configHash + fresh challenge`).
   Missing, forged, stale, foreign, or unauthenticated status holds startup—even if all copies agree
   on an older version after a newer commit.
3. **Release (`activateStagedHarness`).** Worker reauthorizes principals, `agentGrants`, and
   repository grants across all staged Sources. Compute confirms Sandbox and CredentialProxy are
   `ready` for the same `configurationId`. Sandbox rechecks peer, binding, and current versions
   for every staged Source, then writes the immutable Pod-owned `-release` ConfigMap. A transport
   bearer cannot release. The outer launcher verifies `-release`, consumes the challenge once, and
   starts stock Box `v0.3.3`. Compute publishes chat only after authenticated Harness serving
   status, readiness, transport, and workspace-node enrollment succeed.
4. **Live renewal (`credsd://`) vs first-release withdrawal (Stop and redeployment).**
   - **Token renewal and expiry without restart.** Unmodified Box `v0.3.3` rotates finite 1-hour
     GitHub App installation tokens and OAuth tokens over its local `credsd://` (`type = "token"`)
     Unix socket (`CREDSD_SOCKET` inside the outer launcher container, outside Box's PID and mount
     namespaces). On demand near expiry, the outer `credsd` bridge serves refreshed TokenService
     tokens without restarting Box and refuses expired tokens. Static model keys stay fixed for the
     run.
   - **First-release withdrawal (verified Stop).** Withdrawal records `pending` immediately in
     OCC/API, returning `503` on new `POST /agents/{agentId}/chat` calls for required model Sources
     even with Worker offline. Stop applies to the whole Agent (HTTP 202 confirms admission only).
     From admission, TokenService refuses issuance and renewal for **every grant** of the retiring
     execution, CredentialProxy refuses delivery (including late in-flight work), and `credsd`
     refuses further renewals once fenced. Worker recovers this fence after restart from persisted
     intent and execution bindings. Already-delivered credentials may still finish work until
     retirement; read back uncertain provider effects without replay.
   - **Confirm retirement.** Compute verifies Pod, execution, and route termination. CredentialProxy
     verifies delivery withdrawal and absence of `-material`, `-release`, and all copies (`404` or
     missing namespace alone never proves retirement). Keep `pending` and block replacement while
     evidence is missing or stale. Report the last possible credential-use timestamp—or `unknown` if
     unproved—while pending and at confirmation. Only after confirmation may OCE separately
     authorize a configuration change and deploy a new Agent revision; Stop grants no redeploy
     authority.
   - **Stretch-goal in-place withdrawal.** Future live withdrawal on one running execution requires
     verified readback of reduced policy on every serving copy before acknowledgment (under
     [RFC-0023](../0023-egress-proxy-credential-lifecycle/protocol.md#withdraw-and-recover), a send
     authorized before live reduction can still start afterward; a retired execution cannot start a
     send after confirmed Stop).
5. **Recover.** After Worker or reply loss, adopt only the authenticated original Pod and release. A
   replacement Pod or restarted launcher rejects the predecessor's challenge, projections, and
   `-release`. Refuse stale copies, rollback to a pre-withdrawal revision, and silent grant
   restoration. Read back uncertain GitHub refs without replay.

## Receiver profile for the split Pod

Where AppArmor blocks the [receiver](https://github.com/strands-agents/box/pull/482) mount, an
installation operator may set `drivers.sandbox.configuration.kubernetes.receiverAppArmorProfile`
(direct stock launch has no receiver). Omission leaves defaults unchanged; otherwise apply
`type: Localhost` and the exact `localhostProfile` to `box-workload` only, rejecting empty names,
paths, inline policy, `Unconfined`, `RuntimeDefault`, and Agent/workspace selection. Fail startup if
unenforced (never fall back), pin the profile per revision across identical nodes, use a new name on
policy change, and qualify proc masks, seccomp, user namespaces, dropped capabilities, TLS, Stop
exit, omission, and missing-profile refusal. Protected split-Pod use also requires the receiver
patch and authenticated descriptor handoff.

## Trust boundary

Stock launch runs Box `v0.3.3`, its `CREDSD_SOCKET` bridge, and the contained Codex child in one Pod
container, keeping the launcher and `CREDSD_SOCKET` outside Box's PID and mount namespaces. In the
split Pod, NetworkPolicy covers the whole Pod and does not separate the file node from the sender;
qualify that the file node reaches Gateway and cannot connect to the live proxy (supplying proxy
address, port, and public CA—never the placeholder—bracketed with authorized Box HTTPS and a
same-port control, recording TCP, TLS, HTTP, and provider effects across replacements). Using a
credential-free allowed endpoint, verify:

- **Existing socket.** Connections opened before enforcement carry zero fresh requests afterward.
- **Transferred socket.** Block passing a connected socket to the file node or block fresh requests
  over it.
- **Lost restriction.** Removing enforcement fails isolation on any new file-node connection;
  restore enforcement and retest sockets opened during the lapse.

| Boundary            | Sandbox requirement                                                                                                                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Process and network | Bind provenance and challenge to the child. Qualify user, mount, PID, and network namespaces, seccomp, and `CREDSD_SOCKET` isolation. Block loopback, direct DNS, direct upstream, and raw-socket bypass.            |
| Files and trust     | Pin live parent config (`box.toml`), `policy.dw`, and read-only public CA object (no writable aliases). Keep signing keys in trusted memory.                                                                         |
| Credentials         | Parent and outer `credsd` bridge hold vault and injector. Child gets placeholders and public trust only—never GitHub App keys, installation tokens, model keys, OAuth secrets, proxy controls, or release authority. |
| Disclosure          | Block leaks via inherited descriptors, `/proc`, file aliases, environment, arguments, mounts, shared state, volumes, Pod manifests, logs, output, auth/control endpoints, proxies, and redirects.                    |

Apply [grant admission](strands-box-agent-policy.md#decision) before provisioning. Release permits
execution only; [route and credential use](strands-box-agent-policy.md#policy-and-credential-boundary)
require separate authorization.

## Acceptance Criteria

Extend maintained integration coverage through the real Agent.

| Criterion             | Required evidence                                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AC-0 — Selection (P0) | Exercise OCC Installation, package loader, and Worker/Compute. Verify legacy and v8 `standalone` selections, one typed owner, all [selection checks](#credentialproxy-contract-selection), counts, and cleanup.    |
| AC-1 — Observation    | Read pending and validated terminal status while unready with zero activation. Reject forged, cross-revision, stale, and replacement reports.                                                                      |
| AC-2 — Release        | Prove [staged release through activation](#ownership-and-release) across all staged Sources (model, Git, approved APIs). Hold on unseen commits or stale copies; reject stale releases; reconcile lost replies.    |
| AC-3 — Authority      | Verify caller/child provenance, binding, file identity, read-only CA, `CREDSD_SOCKET` namespace isolation, and cleanup. Reject substitution, replacement, stale release, extra descriptors, and writable aliases.  |
| AC-4 — Containment    | Probe the [boundary](#trust-boundary) with sentinels. Test Policy permit/deny/absence independently of OCE and exercise [pilot criteria](strands-box-agent-policy.md#acceptance-criteria). Preserve OpenShell.     |
| AC-5 — Installation   | Complete the [clean ARM64 Helm journey](../../plans/20261118-strands-box.md#outcome-and-scope) and [ordered checks](../../plans/20261118-strands-box.md#ordered-pull-requests) with independent provider readback. |

## Delivery, alternatives, and open decisions

Submit Driver changes for human review and align shared startup/status fields with v1
credential-push owners while keeping Box internals inside the paired drivers. Direct stock launch
avoids descriptor transfer. For a split-Pod receiver, authenticate both incarnations on the live
connection with independent trust (or a preconnected authenticated channel) and reject substitute
listeners, foreign connectors, stale peers, and unbound same-UID processes; UID, mode `0700`,
claimed digest, in-band nonce, PID, or pidfd alone are insufficient
([Box #482](https://github.com/strands-agents/box/pull/482) checks UID only). Kubernetes bootstrap
hardening and any future proxy Pod require separate qualification.

## Changelog

- 2026-11-18 — Propose a generic held-start observation and release boundary for RFC-20261118-strands-box.
- 2026-11-19 — Select the unqualified native Box parent experiment and make descriptor-transfer requirements conditional.
- 2026-11-30 — Align with `#7641` staged activation across multi-Source revisions, stock Box `v0.3.3` `credsd://` renewal, and verified Stop-and-redeploy withdrawal.
