---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Support multiple Harnesses with different requirements and capabilities

**RFC-20261217-agent-runtime-hosts** · Created 2026-12-17

## Summary

Support multiple Harnesses in one OpenClaw Enterprise (OCE) Installation.
Each Harness declares how to read its Configuration, what it requires to
run and which operations it supports. The OpenClaw Control Plane (OCC)
checks the requirements against policy and the selected Drivers. Each
Agent revision records the approved program and enabled operations.

## Motivation

A Harness calls models and runs tools for an Agent. OCE already
[selects a Harness by ID and execution mode](../../docs/reference/harness-execution.md).
Dedicated OpenClaw and Codex run different programs behind a Gateway.

Adding a Harness still means changing shared code.
[Model selection](../../packages/occ/src/configured-harness.ts) reads OpenClaw
settings. [Deployment](../../packages/occ/src/agent-harness-topology.ts)
applies Gateway defaults. [Automations](../../apps/controller/src/http/agent-automations.ts)
call the Gateway scheduler.

OCE must distinguish **requirements** from **optional capabilities**.
If a Harness needs exclusive storage, the Drivers must guarantee it or
refuse deployment. The same Harness can serve chat without a scheduler
if Automations are disabled.

## Proposal

### What a contributor adds

A contributor supplies a Configuration reader, versioned programs and
typed operation handlers. The API and worker load the same trusted
integrations at startup.

The **host** receives requests. The **engine** calls models and runs tools.
A **program** implements that combination. Its **workload type** tells
the Drivers what to provision and stop.

| Harness            | Host → engine        | Execution properties                        |
| ------------------ | -------------------- | ------------------------------------------- |
| OpenClaw embedded  | Gateway → built-in   | Shared process and storage                  |
| OpenClaw dedicated | Gateway → OpenClaw   | Native worker in a Sandbox                  |
| Codex dedicated    | Gateway → Codex      | Separate app-server and credential delivery |
| Standalone Codex   | HTTP service → Codex | Native app-server threads                   |
| Pi Durable         | HTTP service → Pi    | Retained store with one writer              |

Migrate the three existing deployments. Standalone Codex and Pi Durable
are examples. New Harness implementations, workload types, discovery APIs
and dynamic plugin loading are out of scope.

Solid arrows show existing calls. Dashed arrows show proposed changes.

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
  A["<b>Operator</b><br/>Agent and Configuration"]
  H["<b>Harness integration</b><br/>Requirements and handlers"]
  O["<b>OCC admission</b><br/>Checks policy and placement"]
  R["<b>Agent revision</b><br/>Program and capabilities"]
  C["<b>Compute and Sandbox</b><br/>Workload and storage"]
  F["<b>API and Console</b><br/>Agent actions"]
  A -->|requests deployment| O
  H -.->|supplies requirements| O
  O -.->|records selection| R
  R -.->|selects workload| C
  R -.->|enables operations| F
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef current fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  classDef proposed fill:#F3F4F6,stroke:#98A2AE,color:#344054,stroke-dasharray:4 4
  class A,O,R control
  class C,F current
  class H proposed
```

### Read the Configuration and declare programs

`Configuration.readerId` selects the reader before validation. Reject
unknown readers. The default OpenClaw reader resolves
`openclaw` or `codex`. [Provisioning](../../packages/occ/src/agent-provisioning-requests.ts)
can resolve the Harness before creating an Agent.

```ts
interface HarnessIntegration {
  readonly readerId: string;
  readonly programs: readonly ProgramDefinition[];
  validateDraft(values: Configuration["values"]): void;
  resolve(values: Configuration["values"], mode: HarnessExecutionMode): RuntimeChoice;
}

interface RuntimeChoice {
  readonly readerId: string;
  readonly harnessId: string;
  readonly host: string;
  readonly engine: string;
  readonly modelIds: ReadonlySet<string>;
  readonly values: Configuration["values"];
}
```

`RuntimeChoice` adds reader, host and engine to `ConfiguredHarness`.
This excerpt shows a program's storage requirements and optional file handler.

```ts
interface ProgramDefinition {
  readonly harnessId: string;
  readonly mode: HarnessExecutionMode;
  readonly host: string;
  readonly engine: string;
  readonly program: string;
  readonly version: string;
  readonly usage: "current" | "resume-only";
  readonly workload: string;
  readonly storage: { readonly retained: boolean; readonly exclusiveWriter: boolean };
  readonly workspaceFiles?: ControllerWorkspaceFilesAccess;
}
```

One Harness can support several engines in the same mode. An embedded
`openclaw` Gateway could start local Codex instead of its built-in engine.
Keep rejecting this choice without explicit Installation approval and
Driver support.

### Approve the deployment

The Installation builds [`HarnessResolver`](../../docs/reference/harness-execution.md#resolver)
from registrations. It approves the Harness ID and mode. OCC then matches
the host and engine within that registration. The OpenClaw integration
keeps the `OpenClawProgram` mapping and Kubernetes launch settings.

```ts
interface AgentRuntimes {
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
   `qualify` requires exactly one current program. Compute and any selected
   Sandbox must support its workload, isolation, networking, credential
   delivery, storage and readiness checks. Never bypass a selected Sandbox.
   Reject unsupported Channels, plugins and credential bindings.
2. `authorize` checks the Agent's program grant. Check compatibility and
   authority before preparing Channels, repository access or credentials.
   Recheck mutable inputs under lock.
3. After Model Provider rendering and `SandboxDriver.configureAgent`,
   verify the effective engine, models, workspace path, tool policy,
   protected network ranges and credential recipients. Reject mismatches
   before queuing work.

`AgentRevision.harness` retains ID, mode and descriptor version for existing
readers. `AgentRevision.harnessSelection` pins the program independently.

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
accepts only `modelProvider`. [Compute](../../packages/occ/src/deployment-revision.ts)
saves approval in `compute.admission` and trusted launch inputs in
`compute.runtimeInputs`. Pin image digest, command, storage and network
policy. Exclude secrets.

### Enable operations per Agent

Two Agents can share an image while only one has file access.

- **Supported.** The integration supplies a handler or reuses one from OCE,
  such as [workspace file access](../../apps/controller/src/gateway/contracts.ts).
  Pi Durable could offer chat alone until its integration or OCE provides
  scheduling, execution and run history for Automations.
- **Enabled.** Installation policy and Agent settings narrow that set.
  Reject explicit requests for unsupported operations. Changes require
  a new revision.
- **Available.** If the file handler goes offline, only file access fails.
- **Authorized.** Check the caller's permission on the exact Agent before
  dispatch through `activeRevisionId`. Never substitute another Harness.

### Run, replace and stop

The [worker](../../apps/controller/src/worker.ts) reuses `prepareRevision`
and optional `activateRevision`. Before preparation and while serving,
`canResume` rejects a revoked grant, missing program or changed launch
inputs. Only existing revisions can use a `resume-only` version.

For chat, `getChatCompletionsEndpoint` resolves the route and model.
Before activation, verify OCC's relay can authenticate to that revision.
Bind authentication to the route. Never send Gateway credentials to an
independent service.
Retry only a side-effect-free readiness probe. [Forward chat once](../../docs/flows/agent-http-chat.md)
and preserve audit records.

If either revision requires exclusive access to a shared store, use
`requiresStoppedPredecessors` and wait for the previous writer to stop.
Reject recovery on a missing or different store. The Harness decides
whether a submission can resume.
Reusing a [conversation label](../../docs/reference/agent-http-chat.md#conversations-and-execution)
starts another turn.

Stop and retirement verify the saved Compute and Sandbox owners without
requiring the integration or a valid program grant.

## Interface changes

### APIs

[Configuration creation](../../packages/occ/src/configuration-operations.ts)
accepts optional `readerId`. Reads return it and updates cannot change it.
Agent list and detail responses expose `activeCapabilities` from the running
revision. Show no runtime actions for stopped Agents or unreadable revisions.
Keep the selection, launch inputs and routes private.

Preserve [chat](../../docs/reference/agent-http-chat.md#availability-and-failures)
`501` for unsupported and `503` for disabled or unavailable endpoints.
[Native UI](../../docs/reference/agent-native-admin.md) discovery retains
its `200` status response. File and Automation routes add `501` for
operations absent from the revision and return `503` for unavailable handlers.

### IAM

Preserve Agent `deploy`, Configuration `read` and Credential Source checks.
File reads require Agent `read`. Chat and file writes require `operate`.
[Automations](../../docs/reference/agent-automations.md) require a human
session with `operate`. Native UI requires a human session with `operate`
for chat or `administer` for administration.

Built-in programs retain existing approvals. Installation administrators
grant new programs to a specific Namespace, Agent and ServicePrincipal.
Pin the engine and program version. Revocation blocks preparation and new
requests and interrupts streams. Program approval grants no caller permissions.

### Database entities

Add nullable `reader_id` to [`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations).
Version [`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions).
Update its key constraints for the version and selection. Replace Harness
ID checks for model and repository credentials with equivalent checks on
approved delivery methods and recipients.

### Driver contracts

[Configuration Drivers](../../packages/contracts/src/drivers/configuration/index.ts)
retain reader identity, ownership and size checks. Readers identify native
secret locations. OCE enforces secret policy.

[Compute](../../packages/contracts/src/drivers/compute/index.ts) delegates
`renderModelProvider` to the integration using OCC's approved provider
snapshot. [Sandbox Drivers](../../packages/contracts/src/drivers/sandbox/index.ts)
declare supported placements per Harness and enforce the selected policy.

Extend Compute's internal [`SandboxHarnessRuntime`](../../apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts)
to delegate preparation, staged activation, routing, readiness and cleanup.
Only the selected provider provisions its workload and retained storage.

## Simplifications

A resolver alone cannot distinguish engines sharing an ID and mode.
A Driver per Harness duplicates workload management. Move OpenClaw defaults,
model selection and scheduler calls into its integration.

## Acceptance Criteria

Test the API and Console with PostgreSQL, Kubernetes and real processes.

- **AC-1.** Once the contract exists, register another Harness on a supported
  workload without editing OCC, Compute or the worker. Verify settings,
  credential recipients and routing alongside an existing Harness.
- **AC-2.** Enable files for one Agent. Verify caller denial, Console actions,
  unsupported Automations and continued chat after file handler removal.
- **AC-3.** With a test Harness requiring durable recovery, reject a missing
  store or second writer. Resume the same submission without repeating writes.
- **AC-4.** Select different engines under one ID and mode. Reject incompatible
  Sandboxes and altered policies. Block activation if the route reaches
  another revision. Preserve service when parallel preparation fails.
- **AC-5.** Upgrade queued and running revisions. Revoke access during streaming.
  Uninstall the integration and stop only the owned workload.

## Delivery and open decisions

Upgrade database constraints, API and worker readers before enabling writes.
Legacy revisions lack `harnessSelection`. Agent reads omit `activeCapabilities`
for them and preserve existing behavior. Reject missing or malformed selections
in the new format.

In the implementation plan, IAM maintainers must specify grant storage and
revocation. Compute maintainers must specify route authentication and
exclusive storage enforcement.
