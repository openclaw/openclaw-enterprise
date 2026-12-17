---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Support additional Harnesses in OpenClaw Enterprise

**RFC-20261217-agent-runtime-hosts** · Created 2026-12-17

## Summary

Allow a Harness to reuse the OpenClaw Gateway or serve Agent chat through
its own service. OpenClaw Enterprise (OCE) retains control of authorization,
deployment and routing. A Configuration reader interprets the requested
runtime. A Compute adapter starts the approved workload and supplies its
private chat endpoint.

## Motivation

A [Harness](../../docs/reference/harness-execution.md) calls the model and
runs Agent tools. Today an operator can select Codex for that work. The
OpenClaw Gateway still receives chat requests, manages sessions and calls
the Codex app-server.

Standalone Codex would need an HTTP adapter to translate chat requests
into Codex threads and turns. A service built around Pi Durable could
accept chat and maintain its own history. Neither needs the OpenClaw
administration or session protocol.

An operator should be able to deploy either service through the existing
Agent workflow. A contributor should be able to add it without changing
the deployment worker or teaching the chat relay a new protocol.

## Current architecture

In the [current design](../../docs/design.md#agent-execution), the OpenClaw
Control Plane (OCC) asks the [Installation resolver](../../apps/controller/src/composition/production-harness.ts)
whether it approves a Harness ID and execution mode. OCC records the selected
ID, version and mode in an immutable Agent revision. The Compute Driver starts
workloads and locates the endpoint for that revision.

Adding a Harness ID to the resolver leaves three dependencies on OpenClaw.

1. Before resolution, [model policy](../../packages/occ/src/configured-harness.ts)
   accepts only `openclaw` and `codex` in `agentRuntime.id`.
2. [Deployment admission](../../packages/occ/src/agent-harness-topology.ts)
   applies Gateway security defaults to the Configuration.
3. [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
   derives the chat endpoint from Gateway settings. The
   [HTTP relay](../../apps/controller/src/http/agent-chat.ts) can attach a
   Gateway API key.

## Proposal

### Separate conversation handling from turn execution

The **host** accepts private chat requests and manages conversations.
The **engine** calls the model and runs tools. One process can do both.
The same Codex engine can run behind different hosts.

| Harness                    | Execution mode | Host             | Engine                     |
| -------------------------- | -------------- | ---------------- | -------------------------- |
| OpenClaw today             | Embedded       | OpenClaw Gateway | OpenClaw in the Gateway    |
| OpenClaw today             | Dedicated      | OpenClaw Gateway | OpenClaw worker            |
| Codex today                | Dedicated      | OpenClaw Gateway | Codex app-server           |
| Standalone Codex, proposed | Dedicated      | Codex adapter    | Codex app-server           |
| Pi Durable, proposed       | Dedicated      | Pi service       | Pi Durable in that service |

Compute prepares the workload. OCC looks up the [private route](../../docs/flows/agent-http-chat.md)
and sends chat requests to the host. Solid lines show existing paths.
Dashed lines show the proposed service path.

```mermaid
---
config:
  theme: base
  htmlLabels: true
  themeVariables:
    fontSize: 14px
    lineColor: "#87929E"
    edgeLabelBackground: "#FFFFFF"
  flowchart:
    curve: linear
    nodeSpacing: 24
    rankSpacing: 30
    padding: 12
---
flowchart TB
  A["<b>OCC</b><br/>Authorize and relay chat"]
  C["<b>Compute Driver</b><br/>Manage workloads"]
  G["<b>OpenClaw Gateway</b><br/>Manage sessions"]
  S["<b>Independent service</b><br/>Manage sessions"]
  E["<b>OpenClaw or Codex</b><br/>Execute the turn"]
  T["<b>Codex or Pi Durable</b><br/>Execute the turn"]
  A -->|private chat| G
  A -->|look up route| C
  A -.->|private chat| S
  C -->|prepare| G
  C -.->|prepare| S
  G -->|invoke| E
  S -.->|invoke| T
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef current fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  classDef proposed fill:#F3F4F6,stroke:#98A2AE,color:#344054,stroke-dasharray:4 4
  class A,C control
  class G,E current
  class S,T proposed
```

### Add a Harness to an Installation

At startup the controller associates each installed Harness ID with a
reader and supported modes. The operator approves a version and the Drivers
it can use. The contributor chooses how the Harness serves chat.

- **Reuse the Gateway.** Supply launch settings and a connector for the
  engine's protocol. For example, a Gateway could start Codex locally.
  The deployment would still be `openclaw` embedded. The reader must
  preserve the choice of Codex through model configuration.
- **Supply a service.** Implement private `POST /v1/chat/completions`
  with JSON and streaming responses. Declare the image, readiness check,
  credential recipient and storage requirements. Services that meet this
  contract share a Kubernetes adapter.

An independent service uses `dedicated` for its own workload without a
Gateway Pod. Compute and the selected Sandbox must still enforce isolation.
The mode alone cannot establish who can read a model credential.

For example, a contributor could package Pi Durable with an HTTP server
and register a reader for `pi-durable`. The server maps the
[scoped `user` label](../../docs/reference/agent-http-chat.md#conversations-and-execution)
to a conversation or starts a new one if absent. Pi owns the history.
OCC forwards each request once. A conversation label cannot identify
a submission for replay.

### Read and approve a Configuration

Add an optional `harnessId` alongside Configuration `values`. OCC can
then select the reader before interpreting native settings.

- With no ID, the OpenClaw reader keeps today's model policy.
  `agentRuntime.id` set to `codex` still selects the Gateway and Codex app-server.
- With `harnessId: "standalone-codex"`, the service reader selects the
  Codex adapter and the same engine. OCC skips Gateway defaults.

OCC calls `validateDraft` on save and `resolve` at deployment, when the
model selection must be complete. The following interfaces are internal.

```ts
type ReadRuntime = (values: Configuration["values"]) => {
  validateDraft(): void;
  resolve(): RuntimeChoice;
};

interface RuntimeChoice {
  readonly harnessId: string;
  readonly host: string;
  readonly engine: string;
  readonly modelIds: ReadonlySet<string>;
  readonly values: Configuration["values"];
}
```

OCC passes the resolved ID and the Agent's mode to
[`HarnessResolver`](../../packages/occ/src/agent-harness-topology.ts).
The Installation implements `AgentRuntimes` once for all registered
Harnesses. It checks which program may run under the approved descriptor.

```ts
interface ExecutionRequest {
  readonly intent: RuntimeChoice;
  readonly harness: RevisionHarnessDescriptor;
  readonly compute: Pick<ComputeDriver, "id" | "implementation">;
  readonly sandbox: Pick<SandboxDriver, "id" | "implementation"> | undefined;
}

interface AgentRuntimes {
  qualify(request: ExecutionRequest): RevisionHarnessDescriptor;
  authorize(
    agent: Readonly<Agent>,
    harness: RevisionHarnessDescriptor,
    development: boolean,
  ): Promise<void>;
  canResume(revision: AgentRevision, use: "prepare" | "serve"): Promise<boolean>;
}
```

At [deployment](../../packages/occ/src/agent-deployment-admission.ts), OCC
reads the locked Agent and Configuration. `qualify` must find exactly one
approved program for the host, engine, models, mode and Drivers. `authorize`
checks permission to use it. After Driver transformations, OCC verifies
the engine, model routes, credential recipients and tool restrictions again.
Apply the same checks to first deployment and redeployment.

### Run the approved revision

Kubernetes Compute selects a `HostAdapter` for the approved host.
The adapter runs in the controller. The host runs in the data plane.
The service adapter can start either example service without branching
on its Harness ID.

```ts
interface HostAdapter {
  request(harness: RevisionHarnessDescriptor): RequestedProgram;
  bind(revision: AgentRevision): RevisionProgram;
}

interface RequestedProgram {
  validateAuth(
    auth: HarnessAuthSnapshot | PlannedModelAuth,
    values: Configuration["values"],
    secrets?: SecretBindings | null,
  ): void;
  resolve(
    auth: HarnessAuthSnapshot,
    values: Configuration["values"],
  ): Readonly<Record<string, unknown>>;
}

interface RevisionProgram {
  prepare(context?: ComputeRevisionContext): Promise<ComputeReadiness>;
  activate(context?: ComputeRevisionContext): Promise<void>;
  chat(): AgentChatCompletionsResolution;
}
```

1. **Admit.** Compute calls `request` to validate credential delivery and
   resolve the operator's launch settings. For new programs, OCC saves the
   host, engine, program version, image digest and storage requirements in
   `AgentRevision.harness.configuration`. Exclude credentials.
2. **Deploy.** The [worker](../../apps/controller/src/worker.ts) calls
   `prepareRevision` and `activateRevision`. Compute uses `bind` to reopen
   the saved version on each attempt. Check engine readiness before activation.
3. **Chat.** Compute's `getChatCompletionsEndpoint` calls
   `bind(revision).chat()` for the private URL and model. OCC selects
   authentication from the saved host identity. The caller cannot select a
   destination. Never send a Gateway key to an independent service.
4. **Withdraw access.** OCC checks `canResume` before preparation and
   while serving. On revocation, refuse new turns and interrupt streams.
   Compute retains enough ownership information to remove the revision's
   workloads after the operator removes the program.

## Interface changes

### APIs

Accept `harnessId` on [Configuration creation](../../packages/occ/src/configuration-operations.ts)
and return it on reads. Keep it fixed across updates. Reject unknown
or conflicting IDs. No changes to `POST /agents/:agentId/chat`.

### IAM

No changes to IAM actions. Preserve exact-Agent `deploy` and `operate`,
Configuration `read` and Credential Source checks. The Installation must
approve the runtime for the Namespace, Agent and ServicePrincipal.

### Database entities

Store the optional ID in [`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations).
Existing rows retain their interpretation. Reuse
[`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions)
for the resolved settings.

### Driver contracts

[Configuration Drivers](../../packages/contracts/src/drivers/configuration/index.ts)
preserve the selector and enforce storage limits. Move native syntax
checks to the reader. Use a shared JSON document type for
`Configuration.values` and `AgentRevision.configuration`.

No changes to public [Compute Driver methods](../../packages/contracts/src/drivers/compute/index.ts).
For independent services, reject Gateway administration, unsupported
placements and incompatible Secret bindings before queuing work.

## Simplifications

A Compute Driver per Harness would duplicate scheduling and cleanup.
Requiring a Gateway connector for every Harness adds a second session
owner for services that already manage conversations. Sharing the Driver
requires it to recognize the host saved in each revision.

## Acceptance Criteria

Use the Agent API on Kubernetes with PostgreSQL and real runtime processes.
Verify workload ownership, credential delivery and request traces.

- **AC-1.** Deploy existing OpenClaw and Codex Configurations unchanged.
  Check placement, credential recipients and chat before and after upgrade.
- **AC-2.** Deploy standalone Codex alongside Gateway-backed Codex.
  Complete a tool call and follow-up through the same chat API. Confirm
  that the standalone deployment creates no Gateway and receives no Gateway key.
- **AC-3.** Register a second service with the same contract. Keep OCC
  and worker code unchanged. Stream replies and verify that different
  principals using the same label reach distinct conversations.
- **AC-4.** Deny an unsupported combination before launch. Change the
  default during a queued deployment and verify the saved version runs.
  Revoke access mid-stream, remove the implementation and verify Stop
  removes only the affected workload.

## Delivery and open decisions

1. Extract the OpenClaw reader, then the Gateway adapter. Preserve existing
   Configurations, revisions and grants.
2. Add explicit selection and the shared service adapter. Upgrade all API
   and worker instances to read and release the new revisions before
   enabling writes. An unknown program must never fall back to OpenClaw.
3. Qualify one independent service end to end, then verify reuse with another.

Before enabling services, IAM maintainers must specify how to store and
revoke grants. Compute maintainers must specify how OCC authenticates
the private route. Record both decisions and end-to-end verification in
the implementation plan.
