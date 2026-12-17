---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Support multiple Harnesses with different requirements and capabilities

**RFC-20261217-agent-runtime-hosts** · Created 2026-12-17

## Summary

An OpenClaw Enterprise (OCE) Installation should support multiple Harnesses,
each with its own settings, execution requirements and optional operations.

We propose a common contract for Harness integrations. Each integration
declares what its Harness needs and which operations it supports.
The OpenClaw Control Plane (OCC) checks these requirements against
Installation policy and the selected Drivers. Each Agent revision records
the approved program, storage requirements and enabled operations.

## Motivation

A Harness calls models and runs tools for an Agent. OCE already
[selects a Harness by ID and execution mode](../../docs/reference/harness-execution.md).
For example, dedicated OpenClaw and Codex run different programs behind
an OpenClaw Gateway.

Adding another Harness still requires changes to shared code.
[Model selection](../../packages/occ/src/configured-harness.ts)
reads OpenClaw settings, [deployment](../../packages/occ/src/agent-harness-topology.ts)
applies Gateway defaults, and [Automations](../../apps/controller/src/http/agent-automations.ts)
use the Gateway scheduler.

OCE must distinguish **requirements** from **optional capabilities**.
If a Harness requires exclusive access to storage, deployment must fail
when the Drivers cannot guarantee a single writer. If the same Harness
supports chat but lacks a scheduler, the Agent should still serve chat
with Automations off.

## Proposal

### Architecture and ownership

A contributor registers a trusted **Harness integration**. It supplies a
Configuration reader, versioned programs and typed operation handlers.

| Owner               | Responsibility                                                              |
| ------------------- | --------------------------------------------------------------------------- |
| Harness integration | Read native settings, declare requirements and handle supported operations. |
| OCC                 | Approve a program, record the decision and authorize each request.          |
| Compute             | Verify settings, manage workloads and route requests.                       |
| Selected Sandbox    | Enforce isolation and manage any workload and storage it owns.              |

The **host** receives requests. The **engine** calls models and runs tools.
A **program** pairs a host with an engine at a specific version. Its
**workload type** tells Drivers what to provision and stop. When an existing
workload type meets the requirements, a contributor can add a Harness
without changing OCC, Compute or the worker.

The first implementation covers the three existing deployments. The last
two rows illustrate how other Harnesses could use the same contract.

| Harness and mode           | Host → engine       | Execution properties                        |
| -------------------------- | ------------------- | ------------------------------------------- |
| OpenClaw embedded          | Gateway → built-in  | Shared process and storage                  |
| OpenClaw dedicated         | Gateway → OpenClaw  | A separate worker runs inference and tools  |
| Codex dedicated            | Gateway → Codex     | Separate app-server and credential delivery |
| Standalone Codex (example) | app-server → Codex  | Native threads over WebSocket               |
| Pi Durable (example)       | Worker → Pi Durable | Retained store with one writer              |

**Example.** An operator configures a Pi Durable Agent for chat alone.
The reader returns `requestedCapabilities: ["chat"]`. OCC selects the
Pi Durable worker, which requires a retained store with one writer.
After checking policy, placement and the Agent's grant, OCC records the
storage requirements and `capabilities: ["chat"]` on the revision.
The program offers no scheduling, so an authorized request to list
Automations returns `501`. Chat stays available.

New Harness implementations, new workload types, discovery APIs and
dynamic plugin loading are outside this proposal.

Solid arrows show existing interactions. Dashed arrows show proposed changes.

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
    nodeSpacing: 24
    rankSpacing: 30
    padding: 12
---
flowchart TB
  Op["<b>Operator</b><br/>Agent Configuration"]
  Int["<b>Harness integration</b><br/>Reader and programs"]
  Occ["<b>OCC</b><br/>Deployment checks"]
  Rev["<b>Agent revision</b><br/>Approved selection"]
  Worker["<b>Worker</b><br/>Prepare and activate"]
  Drv["<b>Compute</b><br/>Workload and routes"]
  Api["<b>OCC API</b><br/>Authorize each use"]
  Op -->|deploys an Agent| Occ
  Int -.->|declares requirements| Occ
  Occ -.->|records the selection| Rev
  Rev -.->|program and storage| Worker
  Rev -.->|enabled operations| Api
  Worker -->|requests preparation| Drv
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef control fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef current fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef proposed fill:#F3F4F6,stroke:#98A2AE,color:#344054,stroke-width:1px,stroke-dasharray:4 4
  class Op actor
  class Occ,Rev control
  class Worker,Drv,Api current
  class Int proposed
```

### How OCC selects a program

The API and worker load the same trusted integrations at startup.
`Configuration.readerId` selects the reader before validation. OCC rejects
unknown IDs. The default OpenClaw reader handles both `openclaw` and
`codex`. [Provisioning](../../packages/occ/src/agent-provisioning-requests.ts)
can identify the Harness before creating an Agent.

The reader validates the draft and returns a `RuntimeChoice`. It identifies
the primary model for [credential presets](../../apps/controller/src/composition/model-credential-presets.ts).
The integration also identifies native secret locations so OCE can enforce
secret policy.

OCC matches that choice to a registered `ProgramDefinition`. This excerpt
shows one optional handler, `workspaceFiles`.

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
  readonly primaryModel?: { readonly provider: string; readonly id: string };
  readonly requestedCapabilities?: readonly AgentCapability[];
  readonly values: Configuration["values"];
}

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
  renderModelProvider?(
    choice: RuntimeChoice,
    provider: ResolvedModelProvider,
  ): Configuration["values"];
}
```

A Harness can support multiple execution engines in the same mode. For
example, OpenClaw can already run turns through a local Codex app-server.
OCE currently requires dedicated execution for Codex.

Selecting the engine separately from the Harness ID and execution mode
would let OCC approve local Codex for an embedded OpenClaw Gateway when
Installation policy permits it and the selected Drivers can enforce the
engine's execution, isolation and credential requirements.

OCC uses `AgentRuntimes` to check the choice. `AgentRevision.harness`
keeps the ID, mode and descriptor version. `AgentRevision.harnessSelection`
records the program version, storage requirements and enabled operations
so a later change to the default cannot silently switch programs.

```ts
type AgentCapability = "chat" | "workspaceFiles" | "automations" | "browserUi";

interface HarnessSelection {
  readonly readerId: string;
  readonly host: string;
  readonly engine: string;
  readonly program: string;
  readonly programVersion: string;
  readonly storage: ProgramDefinition["storage"];
  readonly capabilities: readonly AgentCapability[];
}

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

### Deployment admission and Model Provider rendering

The Installation builds [`HarnessResolver`](../../docs/reference/harness-execution.md#resolver)
from the registered integrations. On Agent save and deploy, OCC checks
the Harness ID and mode with the resolver, then matches the host and engine
within that registration. The OpenClaw integration keeps its
`OpenClawProgram` mapping and Kubernetes launch settings.

Before queuing a [deployment](../../packages/occ/src/agent-deployment-admission.ts),
OCC requires three checks.

1. **Find a program and check placement.** `qualify` requires exactly one
   matching `current` program. Compute and any selected Sandbox must support
   the workload, isolation, networking, credential delivery, storage and
   readiness checks. OCC rejects incompatible Channels, plugins or credential
   bindings. It cannot bypass a selected Sandbox.
2. **Check the Agent's grant.** `authorize` verifies that the Agent may
   run this program. OCC checks compatibility and authority before preparing
   Channels, repository access or credentials. It rechecks mutable inputs
   under lock.
3. **Verify the effective settings.** After Model Provider rendering and
   `SandboxDriver.configureAgent`, Compute checks the engine, models,
   workspace path, tool policy, protected network ranges and credential
   recipients against the approved values. Any mismatch blocks deployment.

**Named Model Providers.** On save and deploy, OCC passes the approved
provider snapshot to the program's `renderModelProvider`. This method
renders native Configuration values. If it is absent, OCC rejects the
named provider.

Compute builds `harness.configuration` from the same snapshot. Keeping the
program selection separate preserves each Driver's settings format. For
example, the [Kubernetes reader](../../apps/controller/src/drivers/compute/model-provider.ts)
accepts only `modelProvider`.

[Compute](../../packages/occ/src/deployment-revision.ts) records its approval
in `compute.admission` and trusted launch inputs in `compute.runtimeInputs`.
The revision pins the image digest, command, store identity and network
policy. These records exclude secrets.

### Enable operations per Agent

Agents running the same program can enable different operations. The
reader maps Configuration settings to `requestedCapabilities`. When this
field is absent, built-in programs keep their defaults and new optional
operations stay off.

- **Does the program support the operation?** The integration supplies a handler or
  reuses one from OCE, such as [workspace file access](../../apps/controller/src/gateway/contracts.ts).
  Automations require scheduling, execution and run history. Either OCE
  or the integration can provide them.
- **Is it enabled for this Agent?** OCC records the requested operations
  that the program supports and policy permits. An explicit request for an
  unsupported or forbidden operation blocks deployment. Changes require a
  new revision.
- **May this caller use it?** OCC checks the caller's permission on the
  specific Agent before dispatching to the revision named by `activeRevisionId`.
- **Is the handler available?** If the file handler goes offline, file
  requests fail while chat continues. OCC never substitutes another Harness.

### Run, replace and stop

The [worker](../../apps/controller/src/worker.ts) uses `prepareRevision`
and, when available, `activateRevision`. Before preparation and while
serving requests, `canResume` checks the saved program, grant and launch
inputs. A missing program, revoked grant or changed launch inputs prevent
preparation and service. Only existing revisions can use a `resume-only` version.

**Chat readiness.** When chat is enabled, activation requires a successful
probe using the same route and authentication as live chat. OCC can retry
the probe because it has no side effects and starts no turn. OCC
[forwards each chat request once](../../docs/flows/agent-http-chat.md)
and preserves audit records.

**Storage and recovery.** OCC compares store identities and requirements at
admission. Before preparation, the worker repeats the comparison for each
live predecessor. If both revisions share a store and either requires
exclusive access, the worker waits for the previous writer to stop.
This rule still applies when the replacement allows shared access.

A missing or different store blocks recovery. The Harness decides whether
it can resume an interrupted submission. Reusing a
[conversation label](../../docs/reference/agent-http-chat.md#conversations-and-execution)
starts a new turn.

**Cleanup.** Stop and retirement check the saved Compute and Sandbox owners.
Authorized cleanup can proceed without the Harness integration or a valid
program grant.

## Interface changes

### APIs

- [Configuration creation](../../packages/occ/src/configuration-operations.ts)
  accepts an optional `readerId`. Reads return it and updates cannot change it.
- Agent list and detail responses expose `activeCapabilities` from the
  running revision. The Console hides runtime actions for stopped Agents
  or unreadable revisions. The selection, launch inputs and routes stay private.
- [Chat](../../docs/reference/agent-http-chat.md#availability-and-failures)
  keeps `501` for unsupported endpoints and `503` for disabled or unavailable
  endpoints. [Native UI](../../docs/reference/agent-native-admin.md) discovery
  keeps its `200` status response.
- File and Automation routes return `501` for operations absent from the
  revision and `503` when an enabled handler is unavailable.

### IAM

**Caller permissions.** Preserve Agent `deploy`, Configuration `read` and
Credential Source checks. File reads require Agent `read`. Chat and file
writes require `operate`. [Automations](../../docs/reference/agent-automations.md)
require a human session with `operate`. Native UI requires a human session
with `operate` for chat or `administer` for administration.

**Program grants.** Built-in programs keep existing approvals. Installation
administrators grant a program to a specific Namespace, Agent and
ServicePrincipal. The grant pins the engine and program version. It gives
callers no permissions. Revocation blocks preparation and new requests and
interrupts active streams.

### Database entities

- Add nullable `reader_id` to
  [`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations).
- Version [`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions)
  and update its key constraints for the format version and `harnessSelection`.
- Replace Harness ID checks for model and repository credentials with
  equivalent checks on approved delivery methods and recipients.

### Driver contracts

[Configuration Drivers](../../packages/contracts/src/drivers/configuration/index.ts)
preserve the reader ID and enforce ownership and size limits.
[Sandbox Drivers](../../packages/contracts/src/drivers/sandbox/index.ts)
declare supported placements per Harness and enforce the selected policy.

[Compute Drivers](../../packages/contracts/src/drivers/compute/index.ts)
build and verify the settings described in [deployment admission](#deployment-admission-and-model-provider-rendering).
Two methods change.

- `requiresStoppedPredecessors` checks both the candidate and its live
  predecessors.
- `getChatCompletionsEndpoint` keeps its availability statuses. When chat
  is available, it returns a `ChatTarget` bound to the approved revision.

Within Kubernetes Compute, extend
[`SandboxHarnessRuntime`](../../apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts)
to delegate preparation, staged activation, routing, readiness and cleanup.
Only the selected provider provisions its workload and retained storage.

### Chat across Harnesses

Harnesses that support chat share one public HTTP API. OCC can forward
requests to the existing Gateway endpoint or call the integration's
handler. For example, a standalone Codex integration could connect
directly to the app-server over WebSocket without an HTTP chat wrapper.

```ts
type ChatTarget =
  AgentChatCompletionsEndpoint | { readonly model: string; readonly handler: HarnessChat };

interface HarnessChat {
  probe(signal: AbortSignal): Promise<void>;
  send(turn: ChatTurn, signal: AbortSignal): AsyncIterable<ChatEvent>;
}

interface ChatTurn {
  readonly conversation?: string;
  readonly messages: readonly unknown[];
  readonly options: Readonly<Record<string, unknown>>;
}

type ChatEvent = { readonly type: "text"; readonly delta: string } | { readonly type: "done" };
```

Compute binds either target to the revision's route and authentication.
It must never send Gateway credentials to another host. OCC scopes the
conversation key to the Agent and caller. The integration maps that key
to its own state. For example, resuming a Codex thread requires its ID
and stored history. A Pi Durable worker could look up the conversation
in its retained store.

The handler rejects unsupported messages and options before starting a
turn. OCC encodes text as JSON or server-sent events. A stream that ends
before `done` counts as interrupted. OCC signals cancellation if the caller
disconnects or loses access. This cannot undo tool effects.

## Simplifications

The current resolver cannot distinguish engines sharing an ID and mode.
A separate Compute Driver per Harness would duplicate workload management.
Moving OpenClaw defaults, model selection and scheduler calls into its
integration lets other Harnesses reuse the same Drivers.

## Acceptance Criteria

Verify the following through the API and Console with PostgreSQL,
Kubernetes and real processes.

- **AC-1 — Add a Harness.** Register another Harness on a supported workload
  without editing OCC, Compute or the worker. Deploy it alongside an existing
  Harness and verify each program's settings, credential recipients and route.
  Verify JSON and streaming chat when the workload exposes no HTTP chat
  endpoint. Disconnect before `done` and verify OCC never reports success.
- **AC-2 — Enable operations independently.** Deploy the same program for
  two Agents and enable files for one. Check Console actions and caller
  denial. Verify `501` for unsupported Automations. Take the file handler
  offline and verify `503` for files while chat continues.
- **AC-3 — Protect stored state.** Use a Harness that supports durable
  recovery. Reject a missing store or second writer. Resume the same
  submission without repeating writes. Switch to a program that allows
  shared access to the same store and verify the old writer stops first.
- **AC-4 — Enforce the selected program.** Select different engines under
  one ID and mode. Verify each renders the same approved Model Provider in
  its native format. Reject incompatible Sandboxes and altered policies.
  Block activation if the route reaches another revision. Keep the previous
  revision serving when parallel preparation fails.
- **AC-5 — Upgrade, revoke and remove.** Upgrade with queued and running
  revisions. Revoke a grant during chat and verify the stream stops.
  Uninstall the integration and verify that an authorized Stop removes
  only the owned workload.

## Delivery and open decisions

Update database constraints, API readers and worker readers before writing
the new revision format. For legacy revisions without `harnessSelection`,
Agent reads omit `activeCapabilities` and preserve existing behavior.
Reject missing or malformed selections in the new format.

The implementation plan must specify how IAM stores and revokes program
grants and how Compute authenticates routes and enforces exclusive storage.
IAM and Compute maintainers own those decisions. The acceptance criteria
remain unverified until implementation.
