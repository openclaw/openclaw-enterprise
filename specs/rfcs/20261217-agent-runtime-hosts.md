---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Support multiple Harnesses with different requirements and capabilities

**RFC-20261217-agent-runtime-hosts** · Created 2026-12-17

## Summary

Support multiple Harnesses in one OpenClaw Enterprise (OCE) Installation
through a common integration contract. Each Harness defines its own
Configuration format, execution and recovery requirements, and supported
operations. The OpenClaw Control Plane (OCC) checks those requirements
against Installation policy and the selected Drivers. It records the
approved execution settings and enabled operations on each Agent revision.

## Motivation

A Harness calls models and runs tools for an Agent. OCE already
[records a Harness ID, version and execution mode](../../docs/reference/harness-execution.md)
for each revision. Adding an ID to the resolver alone leaves OpenClaw
assumptions in shared code. [Model selection](../../packages/occ/src/configured-harness.ts)
reads OpenClaw settings before resolution. [Deployment](../../packages/occ/src/agent-harness-topology.ts)
applies Gateway defaults. [Automations](../../apps/controller/src/http/agent-automations.ts)
use the Gateway's scheduler.

OCE needs to distinguish **requirements** from **optional capabilities**.
For example, a Harness may need exclusive access to persistent storage
to resume interrupted work. Without that guarantee, deployment must fail.
A missing scheduler has a different consequence. The Agent can run
with Automations disabled.

## Proposal

### What each Harness defines

An Installation registers trusted Harness integrations at startup. Each
integration provides a Configuration reader, one or more ways to run the
Harness and handlers for supported operations. An integration can reuse
an existing workload type and implement only the operations it offers.

| Property      | Harness integration                                      | OCE responsibility                                                       |
| ------------- | -------------------------------------------------------- | ------------------------------------------------------------------------ |
| Configuration | Native schema, defaults and model selection              | Apply model policy to the resolved models                                |
| Execution     | Supported modes, programs and readiness checks           | Check Compute and Sandbox compatibility                                  |
| Access        | Tool restrictions, isolation and credential recipients   | Enforce restrictions and deliver credentials only to approved recipients |
| Recovery      | State ownership, storage needs and safe restart behavior | Preserve the required storage and prevent incompatible replacement       |
| Operations    | Native handlers or compatible OCE handlers               | Enable operations per revision and authorize each request                |

Solid arrows show the existing deployment path. Dashed arrows show the proposed
flow of Harness requirements and enabled operations.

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
  A["<b>Agent</b><br/>Configuration and mode"]
  H["<b>Harness integration</b><br/>Requirements and handlers"]
  O["<b>OCC admission</b><br/>Check grants and Drivers"]
  R["<b>Agent revision</b><br/>Program and capabilities"]
  C["<b>Compute and Sandbox</b><br/>Run the approved program"]
  F["<b>API and Console</b><br/>Offer enabled operations"]
  A --> O
  H -.-> O
  O --> R
  R --> C
  R -.-> F
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef current fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  classDef proposed fill:#F3F4F6,stroke:#98A2AE,color:#344054,stroke-dasharray:4 4
  class A,O,R control
  class C,F current
  class H proposed
```

### Read the native Configuration

An optional, immutable `harnessId` selects the Configuration reader
before validation and defaulting. Omission preserves today's OpenClaw
behavior. Reject unknown IDs and conflicting settings.

The reader validates drafts. For deployment it resolves the **host**
that handles requests and the **engine** that runs model calls and tools.
They can share a process. Execution mode describes placement. A Harness
can support several engines in the same mode.

```ts
interface RuntimeChoice {
  readonly harnessId: string;
  readonly host: string;
  readonly engine: string;
  readonly modelIds: ReadonlySet<string>;
  readonly values: Configuration["values"];
}
```

### Approve the deployment

OCC calls the selected integration through the Installation's internal
`AgentRuntimes` interface. The excerpt shows the shared methods.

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

During [admission](../../packages/occ/src/agent-deployment-admission.ts),
OCC locks the Agent and Configuration. [`HarnessResolver`](../../docs/reference/harness-execution.md#resolver)
checks the ID and mode. `qualify` matches the request to one installed
**program**, a versioned implementation of the host and engine. It rejects
ambiguous matches and requirements the selected Drivers cannot meet.
`authorize` checks the Agent's grant.

`qualify` returns a Harness descriptor with the selection in
`configuration.occExecutionV1`. Only OCC writes this field. Save
`readerId` for explicit selections. The program and Harness versions
can change independently.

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

Only trusted Installation code supplies commands, images and routes.
On deployment and redeployment, verify that Model Provider rendering
and Sandbox changes preserve the approved engine, models, tool policy
and credential recipients. Reject mismatches before queuing work.
Save the resolved launch settings, image digest and storage requirements
alongside the selection. Exclude credential values.

### Enable operations per Agent

- **Supported.** The integration supplies a typed handler. It can use an OCE
  implementation such as [workspace file access](../../apps/controller/src/gateway/contracts.ts).
- **Enabled.** Installation policy and Agent settings narrow that set.
  Reject explicit requests for unsupported operations. Record the enabled
  names in `capabilities`. New handlers require redeployment.
- **Available.** Losing one handler leaves unrelated operations available.
- **Authorized.** Check caller permissions first. Then dispatch through the
  active revision's handler. Return `501` for an unsupported or disabled
  operation and `503` for an unavailable handler. Never fall back to another
  Harness.

### Preserve execution and recovery guarantees

The [worker](../../apps/controller/src/worker.ts) reuses `prepareRevision`
and `activateRevision`. `canResume` checks the grant and exact saved
program and launch settings before preparation and while serving.
Refuse work if the approved program disappears or changes. Compute verifies
engine readiness before switching traffic and enforces exclusive storage
access when required. The Harness decides which interrupted work can resume.
Stop must still remove owned workloads after uninstallation.

For chat, Compute's `getChatCompletionsEndpoint` supplies the private
route and model. OCC authenticates to that host, [forwards once](../../docs/flows/agent-http-chat.md)
and interrupts streams on revocation. A service may implement private
`POST /v1/chat/completions` with JSON and streaming responses directly.
Reusing a [conversation label](../../docs/reference/agent-http-chat.md#conversations-and-execution)
submits another turn. Recovery needs the original submission identity.

### Worked examples

**OpenClaw.** Embedded execution shares the Gateway's resources. Dedicated
native execution requires a Sandbox that provisions an isolated worker.
If an Agent opts into local Codex under Harness `openclaw` in `embedded`
mode, the renderer must write `agentRuntime.id: "codex"` from the approved
engine. Installing the integration leaves existing Agents unchanged.

**Standalone services.** Standalone Codex and Pi Durable could share a
Compute implementation. Each integration registers a profile. Only
`current` programs accept new deployments. A `resume-only` version can
serve approved revisions.

```ts
interface ServiceProfile {
  readonly host: string;
  readonly version: string;
  readonly engine: string;
  readonly model: string;
  readonly image: string;
  readonly storage: "retained" | "ephemeral";
  readonly workspaceFiles?: ControllerWorkspaceFilesAccess;
  readonly usage: "current" | "resume-only";
}
```

Standalone Codex could map conversations to native threads. Neither
service needs an OpenClaw Gateway or its credentials.

**Pi Durable.** To resume interrupted work, this integration requires
retained storage and one writer. After replacement, verify the store's
identity and recheck authorization before resuming the same submission.
Pi can retry a replay-safe tool. For external writes, the tool must reuse
an idempotency key that the recipient enforces. Pi reports interrupted
unsafe actions without repeating them.

Pi could initially offer chat alone. With an OCE file handler installed,
the operator could deploy `workspaceFiles: true` using the same image.
Automations require a Harness or OCE implementation of scheduling,
execution and run history.

## Interface changes

### APIs

[Configuration creation](../../packages/occ/src/configuration-operations.ts)
accepts `harnessId` and reads return it.
`GET /namespaces/:namespaceId/agents/:agentId` returns `activeCapabilities`
for new programs. Older revisions omit it. Console actions follow the
active revision. Plugin and channel settings follow the displayed Configuration.
Keep `POST /agents/:agentId/chat` unchanged.

### IAM

No new IAM actions. Capabilities grant no permissions. Preserve exact-Agent
`deploy` and `operate`, Configuration `read` and Credential Source
checks. Workspace reads
require Agent `read` and writes require `operate`. Bind approval for the engine
and program version to the Namespace, Agent and ServicePrincipal.

### Database entities

Add nullable `harness_id` to [`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations).
Keep existing rows unchanged. Store the selection in
[`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions).

### Driver contracts

[Configuration Drivers](../../packages/contracts/src/drivers/configuration/index.ts)
retain JSON storage, ownership and size checks. Readers validate native
syntax. Reuse [Compute methods](../../packages/contracts/src/drivers/compute/index.ts)
and preserve Sandbox isolation.

## Simplifications

A Compute Driver per Harness would duplicate deployment and cleanup. Integrations
that use an existing workload type can share Compute. A new workload
type still needs Driver support. This proposal adds no scheduler,
dynamic plugin loader or common recovery protocol.

## Acceptance Criteria

Exercise the API and Console on Kubernetes with PostgreSQL and real
Harness processes. Inspect revisions, workloads and requests.

- **AC-1.** Add a Harness that uses an existing workload type without
  changing OCC, Compute or the worker. Run it alongside an existing
  Harness. Verify distinct settings, storage and enabled operations.
- **AC-2.** Enable files on one revision. Verify Console visibility,
  caller denial, unsupported Automations and handler removal while chat
  continues. Check that another Agent's capabilities stay unchanged.
- **AC-3.** Refuse missing storage or a second writer where exclusivity
  is required. Replace a process mid-turn. Verify recovery of the same
  submission without repeating unsafe effects.
- **AC-4.** Select different engines under one Harness ID and mode.
  Compare rendered settings with the running program. Reject changed
  tool policy or credential delivery. A missing executable must leave
  the previous revision serving.
- **AC-5.** Upgrade with running and queued Agents. Preserve execution
  and credential delivery. Revoke access during streaming and verify
  Stop cleans up only the affected workload after uninstallation.

## Delivery and open decisions

Migrate existing Harnesses first. Upgrade all API and worker instances
to read and clean up new revisions before enabling writes. Qualify another
Harness against the same interfaces.

IAM and Compute maintainers must specify grant storage, revocation,
private route authentication and storage fencing before production use.
