---
status: Proposed
implementation_status: Not implemented
author: jhjaggars
---

# Proposal: cross-cluster callback and workspace storage for remote Provider Harnesses

- **ID:** RFC-20261103-remote-provider-callback-and-storage
- **Created:** 2026-11-03
- **Related:** [PR #4025](https://github.com/openclaw/openclaw-enterprise/pull/4025) (remote provider route), [PR #2183](https://github.com/openclaw/openclaw-enterprise/pull/2183) (sandbox callback isolation), [RFC-0003](0003-gateway-harness-storage-split.md) (Gateway–Harness storage split), [PR #3959](https://github.com/openclaw/openclaw-enterprise/pull/3959) (OpenShell managed Workspaces, excludes cross-cluster deployment)

## Summary

This defines the three responsibilities that selecting a Provider Harness outside the Kubernetes Compute Driver's Pod-selection reach lacks: how the provider's supervisor reaches only its own Agent's Gateway for the workspace-node connection, how OCE identifies its Sandboxes without Harness Pod labels, and who creates the Agent's workspace storage in the provider cluster. All extend the Sandbox Driver contract and reuse the per-Agent relay policy and workspace mount admission, so activation trimming keeps working. Because the network layer cannot fence a superseded revision's supervisor when source CIDRs are shared, the proposal adds an activation-time enrollment fence at the Agent Gateway and keeps the provider workspace claim Agent-scoped until final Agent deletion.

## Motivation

A Sandbox Driver may own the dedicated Harness endpoint (the `harnessEndpoint` contract, `packages/contracts/src/drivers/sandbox/index.ts:358`). Today `network.providerHarness` is one closed object (`additionalProperties: false`) with a `mode` discriminator and two same-cluster variants (`apps/controller/src/drivers/compute/kubernetes/index.ts:644`, schema at `index.ts:3700`): `{ mode: "namespace", port }` for revision-specific Harness Pods, refused with an execution cluster, or the default `{ mode: "fixed", namespace, podLabels, address, port }` for a fixed peer whose `address` must be an IP. The networking reference limits that fixed ClusterIP bridge to owned k3d profiles. When the OpenShell gateway serves endpoints from a separate cluster, neither mode reaches it.

[PR #4025](https://github.com/openclaw/openclaw-enterprise/pull/4025) added a `{ remote: true, address, port }` field before main introduced the `mode` discriminator, so the same proposal is now `{ mode: "remote", address, port }`; review blocked it for the gaps below and it closed unmerged, so main has no remote form. Its live two-cluster run proved routing and sandbox creation, and proved the two gaps this RFC must close:

1. **Callback.** The workspace node dials the Agent Gateway's Envoy route, a ClusterIP Service in the OCE cluster. Compute mints the enrollment against `getGatewayEndpoint` (`index.ts:5415`) and passes the URL to the Sandbox through the setup envelope (`openshell.ts:1125`). From the provider cluster the hostname does not resolve: the recorded run failed with `ENOTFOUND`, the revision stayed incomplete, and transport returned 503. #4025's first answer also admitted every Pod in a namespace labeled `openshell.ai/managed-by: openshell` to every Agent Gateway — additive over the exact per-sandbox policy #2183 established. It was withdrawn; the branch then refused the remote form at startup.
2. **Storage.** At the time of #4025's run, Compute created the approved workspace PVC in the OCE cluster and the remote sandbox Pod referenced that claim in the provider cluster, where none existed, so the run needed a manually created PVC. Main has since landed provider-owned storage for the managed single-cluster mode — `SandboxDriver.workspaceStorage: "provider"` (`contracts/src/drivers/sandbox/index.ts:237`), retained directories without PVC mounts (#6641) — which does not cover a remote provider.

## Goals

- A remote provider configuration that activates a revision end to end — enrollment, model turns, cutover — with no manual provider-cluster setup beyond operator infrastructure.
- The remote form preserves #2183's boundary as far as the network layer allows and supplies a fencing mechanism for the gap it cannot.
- The callback, identity, and storage responsibilities are Driver contract changes, decided here per the repository's Driver-contract rule; the fence names its Agent Gateway owner.
- Fail closed: a remote form without a Sandbox Driver that implements the contract refuses at startup, never degrades to a broad grant.

## Non-goals

- Synchronizing workspace data between clusters. The workspace lives in the provider cluster only, matching [RFC-0003](0003-gateway-harness-storage-split.md).
- Changing the local Pod-peer provider form, embedded mode, or ordinary Agents.
- Owning the inter-cluster network itself (VPN, mesh, or routed CIDRs stay operator infrastructure).
- The broader OpenShell-owned placement and storage direction of [PR #3959](https://github.com/openclaw/openclaw-enterprise/pull/3959), which excludes cross-cluster deployment.

## Proposal

The shape of the remote topology, with proposed connections dashed:

```mermaid
flowchart LR
  subgraph OCE["OCE cluster"]
    C["<b>Compute Driver</b>"]
    G["<b>Agent Gateway</b><br/>Relay policy, /node route"]
    C --- G
  end
  subgraph Provider["Provider cluster"]
    D["<b>Sandbox Driver</b><br/>Peer CIDRs, workspace claim"]
    S["<b>Supervisor</b>"]
    W[("Workspace claim<br/>Approved spec")]
    S --- W
    D -.->|"provider-owned storage"| W
  end
  C -.->|"providerHarness remote"| D
  G -.->|"setup envelope:<br/>enrollment URL"| S
  S -.->|"workspace-node<br/>connection, wss /node"| G
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  classDef data fill:#EEF2F6,stroke:#98A2AE,color:#44505F,stroke-width:1px
  class C,D actor
  class G gate
  class S pending
  class W data
```

### Callback reachability and admission

**Routing.** The setup envelope already carries the enrollment URL, so no new credential is needed. The contract requires the Agent Gateway's routed endpoint (`gatewayRouting`) to be resolvable and reachable from the provider cluster; the operator publishes it through cross-cluster DNS or a routable address. Who owns that route is [open question 1](#open-questions).

**Admission.** Extend the Sandbox Driver contract so revision-scoped peer resolution can return source CIDRs:

```ts
workspaceNodePeerAddresses?(
  context: SandboxNamespaceContext & { readonly revision: Readonly<AgentRevision> },
): Promise<readonly { readonly cidr: string }[] | undefined>;
```

An implementation returns its supervisor's source addresses for that exact revision — for OpenShell, the provider cluster's egress addresses — and refuses a foreign revision, namespace, or harness, as `workspaceNodePeerLabels` does (`openshell.ts:6079`).

Compute renders these CIDRs as `ipBlock` peers inside the same per-Agent `allow-gateway-workspace-node-<agentHash>` policy that today carries the label peers (`index.ts:17212`), so activation pinning, predecessor admission, and `deleteUnwrittenAgentPolicies` trimming keep their semantics: a revision with no resolved peers keeps `ingress: []`, since an empty `from` admits every source.

**What L3 can and cannot guarantee.** Label peers select one Sandbox's Pods, so another Agent's supervisor cannot reach the Gateway and a retired predecessor loses access at the network layer. CIDR peers admit an address range, not a Pod, so revisions of one Agent, or Agents sharing a provider, cannot be distinguished when their CIDRs overlap. The Gateway Deployment is per Agent, shared by its revisions (`index.ts:7025`); the revision-suffixed Gateway object is a configuration ConfigMap (`index.ts:7528`). The node's device identity is the Agent's, scoped to Agent and Harness (`index.ts:12855`) and outliving revisions (`index.ts:13717`); its revision marker is readiness bookkeeping (`index.ts:7050`), and the Gateway refuses no valid pairing (`index.ts:13840`). Locally the label pin is the fence, and #2183 rejected L7-alone reliance; the remote form needs a new mechanism.

**Predecessor withdrawal and fencing.** Activation pins the policy to the activated revision's peers; differing source CIDRs alone remove the predecessor at L3. When they share CIDRs — the normal case — the RFC introduces an **enrollment fence**:

- Preparation already mints each revision's node setup.
- The Gateway keeps, per Agent, the enrollment it accepts. At activation, in the same transition that pins the relay policy, Compute advances that acceptance to the activated revision's enrollment.
- The Gateway then closes any other node connection for that Agent and refuses its credentials: a device token or unredeemed setup code from a superseded revision is rejected before any Gateway effect.

Building it needs a Gateway-side per-Agent accepted-enrollment record refusing superseded credentials (today it only reports connectivity, `index.ts:13827`), an activation step in Compute, and the node-protocol refusal path. It must not regress the local form: maintenance re-activation pins the enrollment it accepts.

**Dev-only variant.** For single-address topologies — one provider node, NodePort or k3d — the driver returns its address as a `/32` (or `/128`): the same mechanism at its smallest range.

### Sandbox identity without Pod labels

A managed provider gateway decides which template labels it accepts. HyperShell renders `allowed_pod_labels` only for operator-mode gateways, and workspace mode is immutable after creation, so a managed gateway never gains the key: a live run against one failed every revision at sandbox creation with `SANDBOX_POD_LABELS_NOT_PERMITTED`, on `0.1.8-rhaiv.0` and `0.1.5`. OCE cannot list Pods in the provider cluster either, so labels there identify nothing.

The remote form sends no Harness Pod labels. It keeps the Workspace ownership metadata it already writes — the `app.kubernetes.io/managed-by` label and the `openclaw.dev/namespace-id` annotation (`openshell.ts:1289`) — and drops the labels Compute forwards as `template.labels` (`index.ts:12756`, `openshell.ts:2571`): `openclaw.dev/agent`, `openclaw.dev/revision`, `openclaw.dev/workload-role`, and `app.kubernetes.io/name`.

In OCE's driver:

- Compute stops identifying a Harness by its Pods: the label-matched readiness and observation of agent Pods (`index.ts:11904`) gives way to the gateway's Sandbox record, whose id and status it reads (`openshell-gateway-client.ts:1916`).
- The NetworkPolicies selecting `openclaw.dev/*` keep their meaning only for OCE-cluster Pods, such as the per-Agent policies selecting `openclaw.dev/workload-role: gateway` (`index.ts:14202`). The remote form adds no selector for provider Pods; the relay policy filled with CIDR peers stays the admission control.

Local and `legacy` integration keep today's behaviour: supplied Harness labels, an `allowed_pod_labels` admitting `openclaw.dev/*`, and the label-matched Pod checks. Fencing inside the provider cluster is the gateway owner's.

### Workspace storage placement and lifecycle

The remote form composes with the landed provider-owned storage. `SandboxDriver.workspaceStorage: "provider"` already makes the Sandbox own durable Harness storage (`contracts/src/drivers/sandbox/index.ts:237`): Compute skips its own claim, the managed OpenShell driver serves retained directories without PVC mounts, and `HarnessResources` exposes the Agent-scoped ensure/delete hooks (`harness/runtime.ts:45-46`). Placement remains open: whether the provider-owned model extends across clusters as-is, or the remote provider needs a claim in its own cluster through a Sandbox Driver member (for example an `ensureWorkspaceStorage` handing the approved Agent-scoped spec to the provider, deleted only at final Agent deletion per #308, `index.ts:6153`). Either way the claim stays Agent-scoped — successors reuse it — and the Driver's `cleanup`, which runs on revision stop, retirement, and Namespace cleanup (`contracts/src/drivers/sandbox/index.ts:398`), must not delete durable state.

## Interface changes

### APIs

No changes.

### IAM

No changes.

### Database entities

No changes.

### Driver contracts

All additions below are proposals; the implementation plan owns their final shapes.

- **Sandbox Driver:** `workspaceNodePeerAddresses` (source CIDRs, revision-scoped, refuse foreign revisions), optional like `workspaceNodePeerLabels`. Storage composes with the landed `workspaceStorage: "provider"` capability; any provider-cluster claim member follows the durable-storage rule above.
- **Agent Gateway:** the enrollment fence — a per-Agent accepted-enrollment record, advanced at activation, that refuses superseded node credentials — is a Gateway capability Compute drives at activation, not a Sandbox Driver member.
- **Compute Driver:** `network.providerHarness` gains a `mode: "remote"` branch carrying `address` and `port`. For it, Compute requires the new Driver members and refuses startup otherwise, as it requires `workspaceNodePeerLabels` of an OpenShell driver today (`index.ts:17095`); renders `ipBlock` peers only from driver-resolved CIDRs, each validated as a `scopedCidr`; and refuses ranges overlapping `gatewayTrustedProxyCidrs`, since a trusted-proxy source bypasses the Gateway's attribution.

### Configuration

```yaml
network:
  providerHarness:
    mode: remote
    address: 192.0.2.10 # one exact IP; bare or /32, /128
    port: 8443 # must serve WSS
gatewayRouting:
  hostname: agents.example.com # must resolve in the provider cluster
```

The remote address keeps #4025's validation: one IP, WSS endpoint, no credentials in the URL. Whether a provider-cluster storage class needs an explicit setting is [open question 2](#open-questions).

### Failure modes

- **Remote form without contract support** — startup refusal naming the missing capability; no policy is written.
- **No peers resolved** — the relay policy keeps `ingress: []`; preparation waits with a stated cause rather than admitting broadly.
- **Fence cannot be advanced** — activation retries; the predecessor keeps serving, so a successor is never admitted while its predecessor retains access.
- **Unreachable callback** — the supervisor's connection fails; the revision stays incomplete and transport returns 503.
- **Storage cannot be created or scheduled** — the sandbox stays unschedulable; preparation fails with the provider's cause and retries.
- **Retirement or namespace cleanup** — revision retirement and stop preserve the Agent-scoped claim; final Agent deletion and Namespace teardown remove it. An uncertain deletion keeps cleanup pending, as with sandbox deletion today.

### Security considerations

- The withdrawn namespace-wide grant is not reintroduced under any form.
- L4 admission by CIDR is broader than label admission: no existing mechanism fences a superseded revision's supervisor that shares the CIDR, because the Gateway accepts the Agent's device across revisions by design. The compensating control is the enrollment fence, rejecting a retired supervisor's credentials before any Gateway effect; the remote form must not ship without it.
- Remote peer CIDRs must not fall inside `gatewayTrustedProxyCidrs`; Compute refuses the overlap rather than warning, because it would let the provider's supervisor speak as a trusted client.
- Workspace data moves to the provider cluster, which already runs the Harness and holds the content by design; placing the claim there extends no trust beyond that boundary, and the Gateway keeps its private state in the OCE cluster.

## Simplifications

The smallest useful contract is the `/32` variant with provider-owned storage alone: it serves the dev and CI topology without the fence. That is narrower, not simpler — the fence is what makes shared CIDRs safe.

## Alternatives considered

- **Namespace-label ingress (withdrawn).** The grant #4025 shipped is additive over the exact relay policy, cannot be revoked by activation trimming, and depends on a label OpenShell puts on Pods, not namespaces.
- **Existing node acceptance alone.** Admit the provider's CIDR at L4 and rely on the Gateway's node acceptance, which recognizes the Agent's device across revisions. Rejected: it fences nothing — a retired supervisor keeps its effects while its successor serves, and #2183 rejected L7-alone reliance.
- **Gateway-side tunnel or connection reversal.** The callback already connects outward; its only failure is routability, which is operator infrastructure, and a tunnel adds a component and credential without answering the admission question.
- **Provider-pre-provisioned storage.** Require the operator to create the claim by hand, as the live run did. Rejected: the revision stays incomplete until manual setup — the failure this RFC closes; retained only if maintainers prefer verification over creation ([open question 2](#open-questions)).
- **Reuse the existing `executionCluster` mode.** That mode manages a second OCE-owned cluster with its own Envoy routing; a remote provider is provider-owned and outside Compute's reconciliation. Its CIDR-validated egress informs, but does not replace, this proposal.

## Migration

The platform has no production consumers. The local Pod-peer form, embedded mode, and existing policies are unchanged; no persisted data changes. #4025 closed unmerged rather than shipping an unsupported remote form; this RFC is the gate it lacked.
## Conditions for landing the remote form

A future implementation may admit the form when:

1. The Sandbox Driver contract carries the new members, the OpenShell driver implements them, and the remote form sends no Harness Pod labels.
2. Compute validates the form at startup, renders CIDR peers inside the per-Agent relay policy with the trusted-proxy refusal, and the Agent Gateway enforces the activation-driven fence before any Gateway effect.
3. Workspace storage stays Agent-scoped and durable, and an integration test through the regular Agent workflow exercises activation, a model turn, foreign-node refusal, a retired predecessor refused after cutover, and a Sandbox created without Pod labels.

## Open questions

1. **Callback routing owner.** Is an operator-published `gatewayRouting.hostname` the contract, should Compute render a provider-facing callback endpoint (for example a NodePort or LoadBalancer for Envoy), or a launcher-owned bridge? [PR #4024](https://github.com/openclaw/openclaw-enterprise/pull/4024) records a third answer at `efaae2245f`: a selectorless bridge Service whose Endpoints forward to the external gateway, rendered as `providerHarness` with Compute unchanged. That keeps Compute out of the routing decision, but expresses the remote provider as the local `fixed` peer.
2. **Storage ownership.** Main's managed mode (#6641, decision pending in #6649) gives the provider durable storage without PVCs in one cluster. Does the remote form extend that across clusters as-is, or does the remote provider need a claim in its own cluster through a Sandbox Driver member? Who names it — Driver or Configuration?
3. **CIDR granularity and fencing.** Must remote peer CIDRs be disjoint across Agents and revisions, with startup refusal on overlap, or is the enrollment fence sufficient when they overlap? The `/32` variant makes this acute in CI, where supervisors share one address, and the fence needs Gateway-side changes the local form does not.
4. **Scope of initial support.** Ship the `/32` variant first with the general CIDR form behind it, or land both at once?
