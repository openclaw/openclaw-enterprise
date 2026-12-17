---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Support multiple Harnesses with different requirements and capabilities

**RFC-20261217-agent-runtime-hosts** · Created 2026-12-17

## Summary

Support multiple Harnesses in one OpenClaw Enterprise (OCE) Installation.
Each Harness declares how to read its Configuration, what it needs to run
and which operations it supports. The OpenClaw Control Plane (OCC) checks
those requirements against Installation policy and the selected Drivers.
Each Agent revision records the approved program and enabled operations.

## Motivation

A Harness calls models and runs tools for an Agent. OCE already
[selects a Harness by ID and execution mode](../../docs/reference/harness-execution.md).
Dedicated OpenClaw and Codex run different programs behind a Gateway.

Registering a new ID still leaves OpenClaw assumptions in shared code.
[Model selection](../../packages/occ/src/configured-harness.ts) reads OpenClaw
settings before resolution. [Deployment](../../packages/occ/src/agent-harness-topology.ts)
applies Gateway defaults. [Automations](../../apps/controller/src/http/agent-automations.ts)
call the Gateway scheduler.

OCE must distinguish **requirements** from **optional capabilities**.
If a Harness requires exclusive storage, deployment must fail when the
Drivers cannot guarantee it. If that Harness lacks a scheduler, the
Agent can still serve chat with Automations disabled.

## Proposal

### What each Harness defines

Move OpenClaw validation, Gateway defaults and scheduler calls into the
OpenClaw integration. Each Harness integration provides a Configuration
reader, one or more programs and handlers for its supported operations.
The API and worker load the same trusted integrations at startup.

| Property   | Harness integration                            | OCE and its Drivers                                    |
| ---------- | ---------------------------------------------- | ------------------------------------------------------ |
| Settings   | Native schema, defaults and model selection    | Enforce model and credential policy                    |
| Execution  | Supported modes, programs and readiness checks | Verify placement and readiness                         |
| Isolation  | Tool restrictions and credential recipients    | Enforce restrictions and limit credential delivery     |
| Recovery   | Storage needs and safe restart behavior        | Verify storage identity and prevent conflicting writes |
| Operations | Native or OCE handlers                         | Enable operations per revision and authorize requests  |

Solid arrows show today's deployment flow. Dashed arrows show the proposed changes.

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
  O["<b>OCC admission</b><br/>Policy and Driver checks"]
  R["<b>Agent revision</b><br/>Program and capabilities"]
  C["<b>Compute and Sandbox</b><br/>Workload and storage"]
  F["<b>API and Console</b><br/>Agent actions"]
  A -->|requested settings| O
  H -.->|supplies requirements| O
  O -->|saves| R
  R -->|supplies settings| C
  R -.->|enables operations| F
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef current fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  classDef proposed fill:#F3F4F6,stroke:#98A2AE,color:#344054,stroke-dasharray:4 4
  class A,O,R control
  class C,F current
  class H proposed
```

### Read the native Configuration

An optional, immutable `Configuration.harnessId` selects the reader
before validation. The default OpenClaw reader can resolve either
`openclaw` or `codex`. Reject unknown readers and conflicting settings.

`readerId` identifies the reader. `harnessId` in the result identifies the
Harness to deploy.
The **host** receives requests. The **engine** calls models and runs tools.
They can share a process. One Harness can support several engines in
the same execution mode.

```ts
interface RuntimeChoice {
  readonly readerId: string;
  readonly harnessId: string;
  readonly host: string;
  readonly engine: string;
  readonly modelIds: ReadonlySet<string>;
  readonly values: Configuration["values"];
}
```

### Approve the deployment

A **program** is a versioned implementation of a host and engine.
The Installation binds this internal interface to its selected Drivers.

```ts
interface AgentRuntimes {
  readRuntime(
    values: Configuration["values"],
    harnessId?: string,
  ): {
    validateDraft(): void;
    resolve(agent: Readonly<Agent>): RuntimeChoice;
  };
  qualify(
    choice: RuntimeChoice,
    harness: RevisionHarnessDescriptor,
    agent: Readonly<Agent>,
  ): HarnessSelection;
  authorize(
    agent: Readonly<Agent>,
    selection: HarnessSelection,
    development: boolean,
  ): Promise<void>;
  canResume(revision: Readonly<AgentRevision>, use: "prepare" | "serve"): Promise<boolean>;
}
```

1. At [deployment](../../packages/occ/src/agent-deployment-admission.ts),
   OCC resolves the Configuration. [`HarnessResolver`](../../docs/reference/harness-execution.md#resolver)
   checks the resolved ID and requested mode.
2. `qualify` selects exactly one current program. Compute and any selected
   Sandbox must support its workload, isolation, network policy, credential
   delivery, storage and readiness checks. Never bypass a selected Sandbox.
3. `authorize` checks the Agent's program grant. Verify support and authority
   before preparing Channels, repository access or credentials. Recheck
   mutable inputs under lock.
4. Model Provider rendering and `SandboxDriver.configureAgent` can change
   settings. Before queuing work, verify the effective engine, models,
   workspace path, tool policy, protected network ranges and credential
   recipients against the approved requirements. Reject mismatches.

### Record the approved program

OCC saves `AgentRevision.harnessSelection` alongside `AgentRevision.harness`.
Program versions are independent of the Harness descriptor version.

```ts
type AgentCapability = "chat" | "workspaceFiles" | "automations" | "browserUi";

interface HarnessSelection {
  readonly readerId: string;
  readonly host: string;
  readonly engine: string;
  readonly program: string;
  readonly programVersion: string;
  readonly capabilities: readonly AgentCapability[];
}
```

Keep `harness.configuration` under Driver control. The
[Kubernetes reader](../../apps/controller/src/drivers/compute/model-provider.ts)
rejects any key besides `modelProvider`.

[Compute](../../packages/occ/src/deployment-revision.ts) stores approval
in `compute.admission` and immutable launch inputs in `compute.runtimeInputs`.
Bind approval to the image digest, command, storage and effective network
policy. Only trusted Installation code supplies launch settings. Exclude secrets.

### Enable operations per Agent

Two Agents can use the same image for chat while only one has file access.

- **Supported.** The integration provides a typed handler or reuses an OCE
  handler such as [`ControllerWorkspaceFilesAccess`](../../apps/controller/src/gateway/contracts.ts).
- **Enabled.** Installation policy and Agent settings narrow that set.
  Reject explicit requests for unsupported operations at deployment.
  Save enabled names in `capabilities`. Enabling more requires redeployment.
- **Available.** If the file handler goes offline, only file access fails.
  Chat stays available.
- **Authorized.** Each caller needs the corresponding IAM permission.
  Enabling an operation grants no access.

Check caller access on the exact Agent first. Then dispatch through
`activeRevisionId`. Return `501` for unsupported or disabled operations
and `503` for unavailable handlers. Never substitute another Harness.

### Preserve execution and recovery guarantees

The [worker](../../apps/controller/src/worker.ts) reuses `prepareRevision`
and optional `activateRevision`. Before preparation and while serving,
`canResume` rechecks the grant, version and launch inputs. Refuse work
if the program disappears or its command changes. A `resume-only` version
can serve previously approved revisions.

For chat, `getChatCompletionsEndpoint` supplies the private route and model.
Before switching traffic, verify the caller can authenticate to the intended
revision over that route. Retry only a side-effect-free readiness probe.
[Forward chat once](../../docs/flows/agent-http-chat.md), preserve audit
records and interrupt streams on revocation.

Use `requiresStoppedPredecessors` for exclusive storage. Wait for the
previous writer to release the store. Refuse to resume on a missing or
different store. The Harness decides whether to resume the original
submission. Reusing a [conversation label](../../docs/reference/agent-http-chat.md#conversations-and-execution)
starts another turn. Stop uses the saved workload owner even after uninstallation.

### Worked examples

- **OpenClaw.** An embedded Gateway could run its built-in engine or
  start local Codex with `agentRuntime.id: "codex"` under the same
  `openclaw` ID and mode. A Sandbox requiring dedicated execution rejects both.
- **Standalone Codex.** A dedicated service could map HTTP chat requests
  to native app-server threads without a Gateway or its credentials.
- **Pi Durable.** A Pi integration could use the same workload type but
  require retained storage with a single writer. Retry an interrupted write
  only if the recipient enforces the original idempotency key. Pi could offer
  chat alone until its integration or OCE implements scheduling, execution
  and run history for Automations.

## Interface changes

### APIs

[Configuration creation](../../packages/occ/src/configuration-operations.ts)
accepts `harnessId` and reads return it. Preserve `POST /agents/:agentId/chat`.
`GET /namespaces/:namespaceId/agents/:agentId` returns `activeCapabilities`.
Console actions follow the active revision. Editors follow the displayed
Configuration. Suppress runtime actions for stopped Agents or unreadable revisions.

### IAM

No new IAM actions. Preserve Agent `deploy`, Configuration `read` and
Credential Source checks. Chat and workspace writes require Agent `operate`.
File reads require Agent `read`. Bind program approval to the Namespace,
Agent, ServicePrincipal, engine and program version.

### Database entities

Add nullable `harness_id` to [`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations).
Store the selection in [`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions).
Keep launch inputs and private routes out of public revision responses.

### Driver contracts

[Configuration Drivers](../../packages/contracts/src/drivers/configuration/index.ts)
preserve reader identity and enforce ownership, size and secret checks.
Readers validate native syntax. [Compute](../../packages/contracts/src/drivers/compute/index.ts)
records approval with `admitRevision` and launch inputs with `snapshotRuntimeInputs`.

When a [Sandbox](../../packages/contracts/src/drivers/sandbox/index.ts)
owns a service workload, Compute delegates to an adapter for that Driver.

```ts
interface SandboxService {
  readonly driver: SandboxDriver;
  readonly policy: NonNullable<AgentRevision["sandboxPolicy"]>;
  prepare(revision: AgentRevision): Promise<void>;
  ready(revision: AgentRevision): Promise<boolean>;
}
```

Reject placement without the adapter. Only the Sandbox provisions the
workload and storage.

## Simplifications

The resolver cannot distinguish engines sharing an ID and mode.
A Compute Driver per Harness would duplicate deployment and cleanup.
Integrations can share existing workload types. New types require
Driver support.

## Acceptance Criteria

Test the API and Console with PostgreSQL, Kubernetes and real Harnesses.

- **AC-1.** Add a Harness on an existing workload type without changing OCC,
  Compute or the worker. Run it alongside an existing Harness. Check the
  rendered settings, credentials, storage and reachable route.
- **AC-2.** Enable files for one Agent. Verify Console visibility, caller
  denial, unsupported Automations and handler removal while chat continues.
  Check that another Agent using the same program is unaffected.
- **AC-3.** Refuse missing storage or a second writer where exclusivity is
  required. Replace a process mid-turn. Verify recovery of the original
  submission without repeating unsafe effects.
- **AC-4.** Run two engines under the same ID and mode. Reject unsupported
  Sandbox combinations and changed tool policy or credential delivery.
  Block activation if the route reaches the wrong revision. Preserve the
  previous serving revision when parallel preparation fails.
- **AC-5.** Upgrade with running and queued revisions. Preserve execution
  and credential delivery. Revoke access during streaming. Verify Stop
  cleans up only the affected workload after uninstallation.

## Delivery and open decisions

Version the stored revision format. Upgrade API and worker readers
before enabling writes for built-in Harnesses. Older revisions omit `activeCapabilities` and retain existing
behavior. Reject missing or malformed selections in the new revision format.

In the implementation plan, IAM maintainers must define how to store and
revoke program grants. Compute maintainers must define how to authenticate
routes and enforce exclusive storage access.
