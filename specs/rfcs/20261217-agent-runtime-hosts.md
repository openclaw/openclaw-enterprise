---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Support additional Harnesses in OpenClaw Enterprise

**RFC-20261217-agent-runtime-hosts** · Created 2026-12-17

## Summary

Let operators deploy Harnesses that use the OpenClaw Gateway or serve
chat independently. The OpenClaw Control Plane (OCC) approves a program
and its operations for each Agent revision. Compute runs that program.
The API and Console expose the operations enabled on the active revision.

## Motivation

An operator who [selects Codex](../../docs/design.md#agent-execution)
today still deploys the OpenClaw Gateway. The Gateway receives chat
requests, owns the session and calls the Codex app-server.

Standalone Codex could map conversations directly to Codex threads.
A Pi Durable service could keep its own history. Both could use
OpenClaw Enterprise (OCE) for authorization, deployment and routing
without a second session owner.

### Where OCE assumes OpenClaw

[OCC already records](../../docs/reference/harness-execution.md) a Harness
ID, version and execution mode per revision. Extending the [resolver](../../apps/controller/src/composition/production-harness.ts)
alone leaves three problems.

1. [Model policy](../../packages/occ/src/configured-harness.ts) reads OpenClaw
   settings before resolution. [Admission](../../packages/occ/src/agent-harness-topology.ts)
   applies Gateway defaults to them.
2. If a Gateway can run several engines in the same mode, its Harness ID
   no longer tells the model renderer which engine the Agent selected.
3. The [chat relay](../../apps/controller/src/http/agent-chat.ts) can attach
   a Gateway key. [Automations](../../apps/controller/src/http/agent-automations.ts)
   assume Gateway cron. Neither assumption holds for a chat-only service.

## Proposal

### Separate the chat host from the engine

A **Harness** is the runtime approved for an Agent. Its **host** accepts
private chat requests and manages conversations. Its **engine** calls the
model and runs tools. One process can do both.

| Harness                    | Mode                     | Host             | Engine                    |
| -------------------------- | ------------------------ | ---------------- | ------------------------- |
| OpenClaw today             | Embedded                 | OpenClaw Gateway | OpenClaw in the Gateway   |
| OpenClaw today             | Dedicated (experimental) | OpenClaw Gateway | OpenClaw worker           |
| Codex today                | Dedicated                | OpenClaw Gateway | Codex app-server          |
| Standalone Codex, proposed | Dedicated                | Codex adapter    | Codex app-server          |
| Pi Durable, proposed       | Dedicated                | Pi service       | Pi Durable in the service |

OCC authorizes each request and asks Compute for the active revision's
route. Solid arrows show existing paths. Dashed arrows show the proposed
service path.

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
  S["<b>Independent service</b><br/>Manage conversations"]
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

A contributor supplies or reuses a Configuration reader and either a
Gateway connector or a service with its own HTTP server. Independent
services that follow the same contract share Kubernetes deployment code.
They run without a Gateway Pod.

A **program** is a versioned implementation of a host and engine. At
startup the Installation registers its supported models, launch settings,
credential recipients and compatible Drivers. For example, dedicated
OpenClaw still requires a Sandbox that can provision the worker.

### Select a reader before parsing the Configuration

An optional, immutable `harnessId` selects an installed reader before
OCC applies defaults. Omission preserves the OpenClaw reader, including
`agentRuntime.id` set to `codex`. Reject unknown IDs and conflicting settings.

This Configuration requests an installed Pi service.

```json
{
  "kind": "agent",
  "harnessId": "pi-durable",
  "values": { "engine": "pi", "model": "team-assistant" }
}
```

The reader validates drafts on save. At deployment it resolves host
`pi-durable` and engine `pi`. Only the Installation supplies commands,
images and private routes.

```ts
interface RuntimeChoice {
  readonly harnessId: string;
  readonly host: string;
  readonly engine: string;
  readonly modelIds: ReadonlySet<string>;
  readonly values: Configuration["values"];
}
```

### Approve one program for the revision

At [deployment](../../packages/occ/src/agent-deployment-admission.ts), OCC
locks the Agent and Configuration. `HarnessResolver` checks the requested
Harness ID and mode. `qualify` selects one installed program for that
combination, the engine, models and Drivers. Reject missing or ambiguous
matches. `authorize` checks the Agent's grant for that program.

The Installation supplies these internal methods to OCC. They are
shared across Harnesses.

```ts
interface AgentRuntimes {
  readRuntime(
    values: Configuration["values"],
    harnessId?: string,
  ): {
    validateDraft(): void;
    resolve(): RuntimeChoice;
  };
  qualify(request: {
    readonly intent: RuntimeChoice;
    readonly harness: RevisionHarnessDescriptor;
    readonly compute: Pick<ComputeDriver, "id" | "implementation">;
    readonly sandbox: Pick<SandboxDriver, "id" | "implementation"> | undefined;
  }): RevisionHarnessDescriptor;
  authorize(
    agent: Readonly<Agent>,
    harness: RevisionHarnessDescriptor,
    development: boolean,
  ): Promise<void>;
  canResume(revision: AgentRevision, use: "prepare" | "serve"): Promise<boolean>;
}
```

For new programs, `qualify` stores a `HarnessSelection` in the
descriptor's `configuration.occExecutionV1`. This field belongs to OCC.
Save `readerId` when the author specified `harnessId`. The program
version can change independently of the Harness version.

```ts
type AgentCapability = "chat" | "workspaceFiles" | "automations" | "browserUi";

interface HarnessSelection {
  readonly readerId?: string;
  readonly host: string;
  readonly engine: string;
  readonly program: string;
  readonly version: string;
  readonly capabilities: readonly AgentCapability[];
}
```

An Agent opting into a local Codex connector could use Harness `openclaw`,
mode `embedded`, engine `codex` and program `local-codex`. The Model
Provider renderer must write `agentRuntime.id: "codex"` from the approved
engine. Installing the connector alone leaves existing Agents unchanged.

On first deployment and redeployment, recheck the engine, model routes,
tool restrictions and credential recipients after Model Provider and
Sandbox transformations. Reject mismatches before queuing work. OCC
saves Compute's resolved launch settings, image digest and storage
requirements with the selection. Exclude credential values.

### Deploy and route chat

The [worker](../../apps/controller/src/worker.ts) reuses `prepareRevision`
and `activateRevision`. Before preparation and while serving, `canResume`
checks the grant and the exact saved version and launch settings. Never
substitute a new default. Compute verifies engine readiness before
switching traffic. A healthy HTTP server can still have a missing executable.

Compute's `getChatCompletionsEndpoint` returns the private route and model.
OCC authenticates to that host. Never send Gateway credentials to an
independent service.

Services implement private `POST /v1/chat/completions` with JSON and
streaming responses. The host maps the [scoped `user` label](../../docs/reference/agent-http-chat.md#conversations-and-execution)
to a conversation and starts a fresh one when absent. The host decides
what state to retain and when an engine thread can resume. OCC
[forwards each request once](../../docs/flows/agent-http-chat.md).
Repeating a label can continue a conversation and still submit a new turn.

Interrupt streams on revocation. If the program disappears, refuse new
work. Compute retains ownership information so Stop can remove the
workload after uninstallation.

### Enable optional operations per revision

Each program declares the operations its handlers support. Installation
policy and Agent settings can narrow this set. Reject requests to enable
unsupported operations. Save the enabled names on the revision. Adding
a handler cannot expand a running Agent's access.

For example, Pi could start with chat alone. An operator could register
an OCE [workspace file handler](../../apps/controller/src/gateway/contracts.ts)
implementing `read` and `write` on `ControllerWorkspaceFilesAccess`.
Adding `workspaceFiles: true` to the Pi settings enables it on the next
deployment without changing the image. Automations stay unavailable until
a handler provides schedules and run history.

Authorize the caller first. Dispatch only to the active revision's
handler. Return `501` for an unsupported operation and `503` when an
enabled handler is unavailable. Never fall back to the Gateway.

## Interface changes

### APIs

[Configuration creation](../../packages/occ/src/configuration-operations.ts)
accepts `harnessId` and reads return it.
`GET /namespaces/:namespaceId/agents/:agentId` returns `activeCapabilities`
for new programs. Existing revisions omit it. Console actions follow
the active revision even when viewing an older version. Configuration
panels follow the displayed document. Keep `POST /agents/:agentId/chat`
unchanged.

### IAM

No new IAM actions. Capabilities grant no permission. Preserve exact-Agent
`deploy` and `operate`, Configuration `read` and Credential Source checks.
Workspace reads require Agent `read` and writes require `operate`.
Bind approval for the selected engine and program version to the
Namespace, Agent and ServicePrincipal.

### Database entities

Add a nullable `harness_id` to [`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations).
Existing rows retain their meaning. Store the selection in
[`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions).

### Driver contracts

Keep the JSON shape of `Configuration.values`. [Configuration Drivers](../../packages/contracts/src/drivers/configuration/index.ts)
check storage limits and ownership. The selected reader checks native
syntax. Reuse [Compute Driver](../../packages/contracts/src/drivers/compute/index.ts)
methods and preserve Sandbox isolation requirements.

## Simplifications

A Compute Driver per Harness would duplicate deployment and cleanup.
Keeping the existing lifecycle means Compute must recognize each kind of
workload. Engines using the same service contract need no changes to
Compute or the worker. This proposal adds no scheduler or dynamic plugin
system.

## Acceptance Criteria

On Kubernetes with PostgreSQL, exercise the Agent API and Console with
real runtime processes. Inspect revision records, workloads and requests.

- **AC-1.** Upgrade with running and queued OpenClaw and Codex Agents.
  Preserve placement, credential recipients and chat.
- **AC-2.** Select different engines under one Harness ID and mode.
  Verify the rendered provider and running program agree. Reject changed
  tool policy or credential delivery. A missing executable must leave
  the previous revision serving.
- **AC-3.** Deploy standalone Codex and add a second service by
  registration alone. Stream a tool result and follow up. Verify that
  different principals using the same label get distinct conversations.
  Verify that neither service creates a Gateway Pod or receives a Gateway key.
- **AC-4.** Enable files on a new revision. Check Console visibility,
  denied callers, unsupported Automations and handler removal while
  chat continues.
- **AC-5.** Change the default while work is queued. Run the saved
  program, revoke access mid-stream and verify Stop removes only the
  affected workload after uninstallation.

## Delivery and open decisions

Migrate OpenClaw and Codex first. Upgrade all API and worker instances
to read and clean up new revisions before enabling writes. Qualify one
independent service and verify reuse with another.

Before production use, IAM and Compute maintainers must specify grant
storage, revocation and private route authentication in the implementation
plan.
