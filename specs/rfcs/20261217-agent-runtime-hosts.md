---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Support more Harnesses with one Agent lifecycle

- **ID** RFC-20261217-agent-runtime-hosts
- **Created** 2026-12-17
- **Related** [Harness execution](../../docs/reference/harness-execution.md) and [Agent HTTP chat](0040-agent-chat-completions.md)

## Summary

Make it possible to add a Harness to OpenClaw Enterprise (OCE) whether
it uses the OpenClaw Gateway or manages conversations through another host.
Operators deploy, chat with and stop Agents through the same APIs. Each
Agent keeps its own identity and permissions when it changes Harnesses.

Extend the existing Harness resolver to approve three choices together.
Save the result on each Agent revision.

| Choice         | Question it answers                                                     |
| -------------- | ----------------------------------------------------------------------- |
| Harness        | What calls the model and runs tools?                                    |
| Runtime host   | What accepts turns, manages conversations and handles interrupted work? |
| Execution mode | Where does the Harness run?                                             |

A contributor can add a Harness to a compatible host or supply another host
for a Harness. Which additional Harnesses to ship remains a separate decision.

## Motivation

OCE already separates some of these choices. OpenClaw can run its Harness
inside the Gateway or in a dedicated worker. The Gateway can also dispatch
turns to a different Harness. In each case it manages sessions.

This assumption extends beyond the [Harness resolver](../../packages/occ/src/agent-harness-topology.ts).
[Deployment admission](../../packages/occ/src/agent-deployment-admission.ts)
reads native settings, [Compute](../../packages/contracts/src/drivers/compute/index.ts)
declares runtime credential requirements for the whole Driver, and
[Kubernetes chat routing](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
looks for a Gateway. Adding a Harness ID alone leaves these decisions unchanged.

## Proposal

The OpenClaw Control Plane (OCC) decides who can deploy or use an Agent.
Compute manages resources. The host translates an authorized operation into
the protocol its Harness understands. A host can share a process with the
Harness or call it through an adapter. A host that serves HTTP chat needs
an authenticated endpoint even when it runs no Gateway.

The solid arrow shows the existing deployment lifecycle. Dashed arrows show
how chat and workload management would reach the selected host.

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
    nodeSpacing: 36
    rankSpacing: 36
    padding: 14
---
flowchart TB
  OCC["<b>Control plane</b><br/>Admit and authorize"]
  Compute["<b>Compute Driver</b><br/>Manage workloads"]
  Host["<b>Runtime host</b><br/>Manage conversations"]
  Harness["<b>Harness</b><br/>Call models and tools"]
  OCC -->|reconcile revision| Compute
  OCC -.->|authorized chat| Host
  Compute -.->|start and stop| Host
  Host -.->|dispatch turn| Harness
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef existing fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef proposed fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class OCC control
  class Compute existing
  class Host,Harness proposed
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### What a contributor supplies

| Contribution               | Supply                                                                                                                  | Reuse                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| New Harness, existing host | Model and tool requirements, launch settings and a binding to the host's turn protocol                                  | The host's sessions, chat endpoint and recovery behavior                                       |
| New host                   | A settings reader, authenticated operation handlers and a description of the processes, identities and storage it needs | Existing Harness bindings where compatible, OCC authorization and Compute's workload lifecycle |

Register supported combinations in the Installation. An integration that
fits an existing workload type needs no new Compute Driver. Adding it should
leave the shared deployment worker, HTTP relay and Stop logic unchanged.
New resource types still require Driver support for observation and release.

### From Configuration to a running Agent

1. OCC selects the reader by Configuration kind and requested host. Only the
   OpenClaw reader applies Gateway defaults. The reader validates the draft
   and returns the requested host, Harness and model policy.
2. The [resolver](../../apps/controller/src/composition/production-harness.ts)
   takes `(hostId, harnessId, mode)` and returns approved host and Harness
   versions or rejects the combination. Compute and any Sandbox check
   placement. OCC reads transformed settings again and rejects changes
   to the approved selection or model policy.
3. OCC saves the selection, versions, resolved launch inputs, supported
   operations and storage policy with the revision. The [worker](../../apps/controller/src/worker.ts)
   rechecks authority and the pinned implementation before stopping a
   predecessor and before activation. A missing version or changed image
   blocks launch. A new default cannot redirect a saved revision.

### Two examples that test the boundary

**Standalone Codex tests whether the same Harness can use two hosts.**
Today's `agentRuntime.id: codex` keeps the OpenClaw Gateway. An independent
host could map conversations to Codex threads and call the app-server over
standard input and output. Its authenticated adapter and app-server could
share one workload. Both paths use Harness ID `codex` and mode `dedicated`.
Only the OpenClaw path needs Gateway credentials.

**Pi Durable tests who owns recovery.** A host using Pi Durable could
reopen a submission after its server restarts. Compute verifies the retained
store's identity and excludes a second writer. OCC rechecks access. The
host can return an already committed result without another model call
or determine whether interrupted work can resume.

The HTTP chat `user` label selects a conversation. Retrying a submission
needs a separate stable ID. If a tool writes before its result is saved,
the receiver must deduplicate the effect or the host must report uncertainty.
A durable submission API and history transfer are separate decisions.

### Replacement and Stop

OCC distinguishes permission to deploy a new revision from permission to
keep serving a specific revision. If a replacement fails validation, the
authorized predecessor can continue serving even when new deployments of
its host are forbidden.

For an exclusive replacement, withdraw the route before stopping the old
writer. If quota then blocks startup, chat returns `503` even if
`activeRevisionId` still names the predecessor. The worker retries the same
deployment. Only a ready successor can take over the route.

Compute must be able to release resources after the operator removes the
host registration. Verify ownership against the saved resource identities.
If ownership is uncertain, report incomplete cleanup. Stop succeeds only
after the workload has gone. Retain data according to the saved policy.

## Interface changes

### APIs

Add a distinct [Configuration](../../docs/reference/configuration.md) kind,
`agent-runtime`. Its values request `host`, `harness` and `model` by logical
ID. Reject unknown combinations, extra fields and caller-supplied launch
instructions. Existing `kind: "agent"` documents select the OpenClaw host.
An unknown host must never fall back to OpenClaw. PATCH retains the kind.
Revision reads expose the host and supported operations.

Preserve [HTTP chat](../../docs/reference/agent-http-chat.md), including JSON,
streaming, conversation scoping, deadlines, audit and access rechecks. Hosts
must authenticate requests for the selected revision. OCC withholds caller
credentials and never retries a turn automatically. After authorization,
return `501` for unsupported operations such as Gateway administration and
`503` for an unavailable workload.

### IAM

Keep exact-Agent `deploy`, Configuration `read`, model Source checks and
exact-Agent `operate` for chat. The Installation operator must allow the
combination for the Namespace, Agent and service principal. Sharing a
Configuration grants no execution rights. Apply [development mode](../../docs/reference/agents/deployment.md#development-mode)
rules. Check host requirements before manual or automatic credential
provisioning, including before the first deployment. Preserve direct and
managed model delivery policies.

### Database entities

Extend [`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations)
with the new kind. Save the resolved host alongside the Harness in
[`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions).
Store mutable grants separately. Record resource identities as Compute
creates resources so interrupted creation can be reconciled.

### Driver contracts

The [Configuration Driver](../../docs/reference/drivers/configuration.md)
preserves and validates each format. Resolve `requiresAgentRuntimeCredentials`
per approved combination. Keep `getChatCompletionsEndpoint` scoped to the
revision. Reuse Compute preparation, activation, observation, Stop and
retirement. Drivers reject combinations they cannot manage.

## Simplifications

Keeping the Gateway mandatory works for Harnesses that accept its session
model. A Compute Driver per Harness would duplicate placement and cleanup.
Resolving the host once keeps Gateway defaults and session handling local
to the OpenClaw integration. No public plugin SDK is required.

## Acceptance Criteria

Verify with an installed Kubernetes controller, worker, PostgreSQL, real
workload identities, a disposable model Source and a live provider.

- **AC-1 — Extensibility.** Run two Harnesses under one host and one of
  those Harnesses under a second host. Use the same deploy, chat and Stop
  APIs. Verify JSON, streaming, isolated conversations, workload identities
  and credential delivery. Preserve [existing recovery](../../docs/flows/harness-restart-recovery.md).
- **AC-2 — Authorization.** Reject an unapproved pairing before creating
  credentials or workloads. Revoke access during a stream. Verify the stream
  closes and a new request fails. An authorized caller gets `501` for
  unsupported operations without a request reaching the workload.
- **AC-3 — Replacement.** Reject a changed image before drain and verify
  chat still works. Exhaust quota after drain, observe `503`, restore capacity
  and verify the same deployment recovers. Retry cleanup of the predecessor
  and confirm the successor still serves.
- **AC-4 — Release.** Remove host registration and request Stop. Verify the
  Deployment and Pods disappear. A worker unable to verify ownership must
  leave cleanup pending.
- **AC-5 — Recovery.** For a host that advertises recovery, replace the Pod
  and reopen a committed submission under current authority. Verify no
  extra model call and reject a different volume with the same name.

## Delivery and verification

These criteria require implementation and live verification. First isolate
the existing settings reader and express current combinations through the
resolver. Require every eligible worker to understand release before enabling
new writes. Keep incompatible workers out while affected revisions or jobs
remain. The next step after agreement is an implementation plan for AC-1
through AC-5.

## Open question

Should Installation maintainers manage per-Agent grants through Installation
configuration or an audited control plane API? Either must allow revocation
without editing a revision or losing the ability to stop it.
