---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Supporting additional agent harnesses in OpenClaw Enterprise

## The problem

Suppose you maintain a coding agent that runs tools and keeps its own
conversation history. A team wants to deploy it alongside its OpenClaw
Agents and give coworkers access through OpenClaw Enterprise (OCE).

You could teach OCE to recognize your agent and start it on Kubernetes
and still get stuck on the first message. **OCE looks for an OpenClaw
Gateway.** Your agent already has a server. How do you get the message
to that server?

OCE lets operators choose which program runs the tools. We propose
letting them choose which program manages the conversation, too. OCE
would continue to manage each Agent's identity, permissions and deployment.

## How a message gets to an Agent today

Send “Find the failing test” through [Agent HTTP chat](../../docs/reference/agent-http-chat.md).
OCE checks that you can use this Agent and forwards your message to its
Gateway. The Gateway opens a session and passes the work to a **Harness**,
the code that calls the model and runs tools.

The [three current arrangements](../../docs/reference/harness-execution.md#supported-topology)
all start the same way. Each message follows one branch.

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
    nodeSpacing: 22
    rankSpacing: 30
    padding: 12
---
flowchart TB
  Chat["<b>OCE chat API</b><br/>Checks your access"]
  Gateway["<b>OpenClaw Gateway</b><br/>Manages the conversation"]
  Local["<b>OpenClaw</b><br/>Inside the Gateway"]
  Worker["<b>OpenClaw</b><br/>Separate worker<br/>(experimental)"]
  Codex["<b>Codex</b><br/>Separate app-server"]
  Chat -->|forwards the message| Gateway
  Gateway -->|embedded| Local
  Gateway -->|dedicated| Worker
  Gateway -->|dedicated| Codex
  classDef api fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef session fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef harness fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  class Chat api
  class Gateway session
  class Local,Worker,Codex harness
  linkStyle default stroke:#8B949E,stroke-width:1px
```

Now send “Run it again” in the same conversation. Choosing `dedicated`
changes where the test runs. Choosing `codex` changes which program runs
it. In all three cases the Gateway receives the follow-up and knows
which session to continue.

You can see this assumption in two places. OCE [reads OpenClaw settings](../../packages/occ/src/agent-deployment-admission.ts)
when it prepares an Agent. The [Kubernetes Driver](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
consults Gateway settings to find the chat endpoint. A contributor who
needs a different arrangement has to change both paths.

## What would another Harness need?

These examples illustrate two design choices. Neither commits OCE to
shipping a particular integration.

### Standalone Codex — who receives the follow-up?

Suppose we want Codex to manage the conversation directly. We still need
a server that OCE can reach. A small adapter could accept authenticated
chat requests, map each OCE conversation to a Codex thread and talk to a
local Codex app-server over standard input and output.

“Run it again” now goes to the adapter. It finds the thread and asks
Codex to continue. The adapter and Codex can run in one workload without
an OpenClaw process or Gateway credentials.

Both arrangements use the same Harness in the same execution mode.
What changed is **who owns the conversation**. We call that program
the _host_. Here it could be the Gateway or the adapter. A Harness with
its own server can do both jobs.

### Pi Durable — what if the server restarts?

A Harness such as Pi Durable can keep a record of work across restarts.
Imagine it saves the test result, then the server restarts before you
receive the reply. If the host can identify that exact request, it could
return the saved result without calling the model again.

What if the Agent opened a ticket for the failure and crashed before
saving the ticket number? Repeating the action could open a second ticket.
The host needs a way to check the first attempt with the ticket service
or tell you that the outcome is uncertain.

OCE can restart a workload, reconnect the correct storage and check that
you still have access. **The host decides what it can safely resume.**
Recovering a specific request would need a stable request ID. Today's
chat `user` label identifies a conversation. Two identical messages can be
two deliberate requests, so OCE must never resend a turn automatically.

## What a contributor would implement

A Harness that works with the Gateway can reuse its chat endpoint and
sessions. The contributor supplies the code to start the Harness and
pass it a message. A Harness that manages conversations itself can expose
its own endpoint or use an adapter.

Both examples lead to three interfaces.

| What OCE needs to know        | What the integration provides                                                                                         | What OCE does                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| What did the operator choose? | A settings reader that identifies the host, Harness and model.                                                        | Checks permissions and whether the combination can run in the selected mode. |
| What needs to run?            | A list of programs, their credential and storage needs, and a readiness check.                                        | Starts the workload, checks readiness and releases resources on Stop.        |
| Where should a message go?    | An authenticated chat endpoint that handles follow-ups and streams replies. The host defines what survives a restart. | Checks access, forwards the message and records the outcome.                 |

For a workload OCE already knows how to manage, adding another Harness
should leave the shared deployment worker, chat route and Stop logic
unchanged. A chat integration can omit Gateway administration, browser
access and automations.

## Interface changes

### APIs

The [Harness resolver](../../packages/occ/src/agent-harness-topology.ts)
currently checks a Harness ID and execution mode. Add the host ID as an
input. In the Codex example, the Harness stays `codex` and the mode stays
`dedicated`. Changing the host selects the Gateway or the adapter. The
resolver returns approved versions for that combination or refuses it.

Existing [Configurations](../../docs/reference/configuration.md) keep the
OpenClaw host, including those with `agentRuntime.id: codex`. Add a new kind,
`agent-runtime`, for choosing the host, Harness and model by ID. Only the
OpenClaw reader applies Gateway defaults. Reject unknown IDs, changes to
the selection during Sandbox setup and user-supplied commands, endpoints
or mounts in the new format.

Keep `POST /agents/:agentId/chat`. OCE strips caller credentials. The host
must authenticate OCE and verify the request targets its own deployment. After
authorization, distinguish an unsupported operation (`501`) from an
unavailable workload (`503`).

### IAM

Keep the existing [deployment permissions](../../docs/reference/harness-execution.md#iam)
and require `operate` on the Agent for chat. Sharing a Configuration grants
no permission to run its programs. Check the Agent's service principal
and model access before deployment. Check whether the host needs Gateway
credentials even when an operator requests them manually.

### Database entities

An Agent revision records what OCE agreed to deploy. Extend
[`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations)
with the new kind. Save the chosen host and Harness versions, launch settings,
supported operations and storage policy in
[`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions).
A new default must never redirect a running Agent. Operators can forbid
new deployments while allowing a specific revision to keep serving.

### Driver contracts

The [Configuration Driver](../../docs/reference/drivers/configuration.md)
preserves the document kind. The [Compute Driver](../../packages/contracts/src/drivers/compute/index.ts)
determines credential needs per deployment and resolves the chat endpoint
from the saved revision. It records the identities of resources it creates
so it can release them even after the operator removes an integration.

Before replacing an Agent, the deployment worker checks permissions and
verifies that the approved programs are available. If startup then fails, the
database may still name the old version even though nothing is running.
OCE must check readiness before routing chat.

## Simplifications

Keeping the Gateway mandatory would mean tracking the same conversation
twice when a Harness already manages its own sessions. Giving each Harness
a separate Compute Driver would duplicate deployment and cleanup code.
Let each integration reuse the parts it needs.

## Acceptance Criteria

Use a Kubernetes installation with PostgreSQL, real workload identities
and a live model provider. Verify through the Agent API.

- **AC-1 — Add a Harness.** Run two Harnesses through one host, then run
  one of them through a second host. Send a message and a follow-up.
  Verify conversation continuity, streaming, credential delivery and
  [existing OpenClaw recovery](../../docs/flows/harness-restart-recovery.md).
- **AC-2 — Enforce access.** Refuse an unapproved combination before
  creating credentials or workloads. Revoke access during a stream and
  verify that it closes and the next request fails.
- **AC-3 — Replace an Agent.** Reject an invalid replacement and keep the
  current version serving while authorized. In a second deployment,
  block startup with a quota after the old version stops. Verify `503`
  until capacity returns and the same deployment succeeds.
- **AC-4 — Stop an Agent.** Remove the integration and request Stop. Verify
  the Deployment and Pods disappear. Retrying cleanup of an older revision
  must leave its replacement running.
- **AC-5 — Recover a result.** For an integration that promises recovery,
  restart its server and retrieve a committed result without another model
  call. Reject a different storage volume with the same name.

## How to start

First put the three current arrangements behind these interfaces. Keep
their settings and behavior unchanged. Then try a second host. Before
saving a new kind of revision, ensure every worker that can receive a Stop
request knows how to release its resources.

Installation maintainers still need to decide how operators grant or withdraw
permission to use a host for one Agent. The acceptance criteria above need
implementation and live verification.
