---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Bind a runtime host to each Agent revision

- **ID** RFC-20261217-agent-runtime-hosts
- **Created** 2026-12-17
- **Related** [Harness execution](../../docs/reference/harness-execution.md) and [RFC-0040 on HTTP chat](0040-agent-chat-completions.md)

## Summary

Let one Agent run Codex directly on Kubernetes while another continues to
use Codex through the OpenClaw Gateway. Both use the same deployment, HTTP
chat and Stop operations in OpenClaw Enterprise (OCE).

Bind a **runtime host** to each Agent revision. The host accepts turns and
manages conversations. The Harness calls the model and runs tools. The
execution mode determines where the Harness runs.

## Motivation

Today, `agentRuntime.id: codex` selects a dedicated Codex app-server.
The Gateway still owns the conversation. Dedicated OpenClaw also uses a
Gateway, with a different worker. A team that wants Codex to manage threads
directly must still run OpenClaw to use OCE chat.

Consider the two Codex deployments below. Both use the same engine and
`dedicated` mode. They need different chat endpoints, credentials and
cleanup. Saving the host with the revision lets the worker and the chat
route agree on those decisions even after an operator changes the defaults.

## Proposal

Keep every existing [Configuration](../../docs/reference/configuration.md)
on OpenClaw. For standalone Codex, run one private service per Agent revision.
An adapter authenticates the OpenClaw Control Plane (OCC), maps conversations
to Codex threads and talks to a local app-server over standard input and
output. Only the adapter accepts traffic from outside the Pod.

Solid arrows show today's dedicated Codex path. Dashed arrows show the
proposed alternative. Each request follows one path.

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
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  OCC["<b>OpenClaw Control Plane</b><br/>Authorize Agent chat"]
  Gateway["<b>OpenClaw Gateway</b><br/>Manage sessions"]
  Worker["<b>Codex app-server</b><br/>Separate worker Pod"]
  Adapter["<b>Standalone adapter</b><br/>Manage threads"]
  Local["<b>Codex app-server</b><br/>Same Pod as adapter"]
  OCC -->|private proxy| Gateway
  Gateway -->|dispatch turn| Worker
  OCC -.->|private service| Adapter
  Adapter -.->|stdio| Local
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef existing fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class OCC control
  class Gateway,Worker existing
  class Adapter,Local pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### Select the host before applying defaults

1. A Configuration author requests a host and model. OCC selects a settings
   reader by Configuration kind. Only the OpenClaw reader applies Gateway
   defaults. An unknown host fails validation.
2. The [Harness resolver](../../apps/controller/src/composition/production-harness.ts)
   approves an ID and version for the execution mode. Keep `codex` for the
   existing path. Add `standalone-codex` for the new one. The Installation
   maps each approved pair to its host, engine, image digest, operations
   and storage policy. The new format accepts no commands, endpoints,
   credentials or mounts.
3. [Deployment admission](../../packages/occ/src/agent-deployment-admission.ts)
   checks placement and model access. Standalone Codex initially requires
   Kubernetes without a Sandbox. Where a Sandbox transforms settings, OCC
   reads the result again and rejects changes to the host, engine or model
   policy. OCC saves the resolved settings with the Agent revision.
4. The [worker](../../apps/controller/src/worker.ts) rechecks authority and
   the saved implementation before stopping a predecessor. A missing version,
   changed image or unsupported placement blocks launch.

### Keep three decisions separate

| Decision         | Rule                                                                                                                                                                              |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deploy           | The Installation operator must allow this Namespace, Agent and service principal to use the selected version. Sharing a Configuration grants no execution rights.                 |
| Continue serving | OCC checks permission for the specific revision, the current route and readiness. The operator can allow one revision to keep serving while refusing new deployments of its host. |
| Release          | Compute verifies the saved owner and Kubernetes resource UIDs. Stop and retirement must work after the operator removes the host registration.                                    |

Suppose an operator replaces standalone Codex with OpenClaw. If the worker
rejects the replacement before stopping Codex, the authorized Codex route
stays usable. Once draining starts, withdraw that route and wait for the
old writer to stop. If quota then blocks OpenClaw, chat returns `503` even
if `activeRevisionId` still names Codex. The worker retries the same deployment.
Activation routes traffic to the ready successor and ends the predecessor's
permission to serve.

Revocation cuts off access at the next authorization check. It cannot undo
a tool call. Stop must verify that the workload has gone. If ownership is
uncertain, report incomplete cleanup. A late retry must leave a successor alone.

### What survives a restart?

The first standalone adapter keeps thread mappings in memory. Replacing
its Pod starts fresh conversations. [OpenClaw recovery](../../docs/flows/harness-restart-recovery.md)
stays unchanged.

A future host built on Pi Durable could reopen a committed submission after
a server restart. Recovery must verify the original store's identity, exclude
a second writer and recheck authority. A new volume with the same name
cannot establish continuity.

The HTTP chat `user` label identifies a conversation. Repeating a prompt can
run tools twice. Retrying one submission requires its own stable ID. If a
tool writes before its result is saved, the receiver must also deduplicate
the effect or the host must report uncertainty. Durable submissions and cross-host history transfer need
separate decisions.

## Interface changes

### APIs

Extend [Configuration creation](../../docs/reference/configuration.md#create-read-update-and-delete)
with a distinct kind. The model ID below is a placeholder.

```json
{
  "kind": "agent-runtime",
  "values": { "host": "standalone-codex", "model": "<approved model ID>" }
}
```

This keeps arbitrary native keys such as `runtime.host` in `kind: "agent"`
from changing meaning. A PATCH retains the kind. Reject extra fields in the
new format. Return the host and supported operations on Agent revision reads.

Keep [HTTP chat](../../docs/reference/agent-http-chat.md) at
`POST /agents/:agentId/chat`. Preserve JSON, streaming, conversation scoping,
deadlines, audit and access rechecks. The existing `model: "openclaw"`
selector still targets the Agent. The adapter uses the saved model and
accepts only authenticated requests for its revision. Reject unsupported
parameters before execution. Never retry a turn automatically.

Standalone Codex omits Gateway browser access, native administration and
automations. After authorization, distinguish unsupported operations (`501`)
from an unavailable workload (`503`).

### IAM

Keep exact-Agent `deploy`, same-Namespace Configuration `read`, model Source
checks and exact-Agent `operate` for chat. Require
[development mode](../../docs/reference/agents/deployment.md#development-mode)
for unsandboxed execution. Deliver model credentials only to the Harness.
Keep caller credentials out of the adapter. Check the Agent's selected host
before manual provisioning, even before its first deployment. Standalone
Codex receives no Gateway credentials. Switching hosts cannot bypass
checks for lost Gateway credentials.

### Database entities

Allow the new kind in [`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations).
Freeze the host version and launch inputs in
[`agent_revisions`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions)
under `admitted_spec`. Store mutable grants separately. Record resource UIDs
as Compute creates resources. Reconcile interrupted creation by revision
ownership before activation or cleanup.

### Driver contracts

The [Configuration Driver](../../docs/reference/drivers/configuration.md)
preserves the kind and validates each format separately.
Reuse [Compute](../../packages/contracts/src/drivers/compute/index.ts)
preparation, activation, observation, Stop and retirement. Replace the
Driver-wide `requiresAgentRuntimeCredentials` flag with a per-host decision.
Keep `getChatCompletionsEndpoint` scoped to the revision.

The [Kubernetes Driver](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
owns placement, identity, networking and release. Each host supplies a
settings reader, a launch description and handlers for its advertised
operations. Other Compute Drivers reject the new pairing at admission.

## Simplifications

Keeping the Gateway everywhere costs the least and preserves its channels
and browser UI. It leaves standalone execution out of reach. A Compute
Driver per host would duplicate resource ownership and replacement logic.
One installed mapping keeps those responsibilities in Kubernetes and avoids
a public plugin SDK.

## Acceptance Criteria

Use an installed Kubernetes controller, worker and PostgreSQL with real
workload identities, a disposable model Source and a live provider.

- **AC-1 — Coexistence.** Deploy both Codex paths and embedded OpenClaw.
  Complete JSON and streaming turns and a follow-up. Inspect Pods, credentials
  and thread IDs. Only standalone Codex omits the Gateway. Separate principals
  cannot select each other's threads.
- **AC-2 — Refusal.** Share the new Configuration with an unapproved Agent.
  Verify deployment creates no workload or credentials. Revoke access during
  an authorized stream and verify it closes and a new request fails.
  An authorized request for a Gateway-only operation must return `501`
  without reaching the service.
- **AC-3 — Replacement.** Reject a changed image before drain and verify chat
  still works. Block a valid replacement with quota after drain. Observe
  `503`, restore capacity and verify the same deployment recovers. Retry old
  cleanup and confirm the new Pod still serves.
- **AC-4 — Stop.** Remove host registration and request Stop. Verify the
  Deployment and Pods disappear. A worker unable to read the owner must
  never claim success or clear the running reference.

## Delivery and verification

AC-1 through AC-4 require implementation and live verification. First isolate
the OpenClaw settings reader and preserve the existing
[Gateway and Codex recovery checks](../../tests/integration/harness-topology-k3d-real.test.mjs).
Before enabling writes, require every eligible worker to understand release.
Block incompatible workers while affected revisions or queued operations
remain. After agreement, write a plan for one standalone deployment through Stop.

## Open question

Should Installation maintainers expose per-Agent grants in Installation
configuration or through an audited control plane API? Either choice must
allow revocation without editing a revision or losing the ability to stop it.
