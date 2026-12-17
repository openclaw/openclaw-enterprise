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

A Harness is an Agent's runtime. OCE already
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
They can share a process or run separately. A **program** combines a
host, an engine and their execution requirements under one version.
Its **workload type** tells Drivers what to provision and stop.

If Drivers support the workload and its requirements, contributors can
add a Harness without changing shared OCC, Compute or worker code.
The first three rows show the initial scope. The last two are examples.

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
OCC selects the reader by `Configuration.readerId` before validation and
rejects unknown IDs. The default OpenClaw reader handles both `openclaw`
and `codex`.

The reader validates the draft and returns a `RuntimeChoice`. This lets
[provisioning](../../packages/occ/src/agent-provisioning-requests.ts)
check the Harness before creating the Agent. The choice identifies the
primary model for [credential presets](../../apps/controller/src/composition/model-credential-presets.ts).
The integration identifies secret fields so OCE can enforce secret policy.

OCC matches the choice to a registered `ProgramDefinition`.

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
  readonly chat?: "http" | { bind(route: ChatRoute): HarnessChat };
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

Selecting the engine separately would let an embedded OpenClaw Gateway
use a local Codex app-server. OCC could approve this combination if
Installation policy permits it and the Drivers can enforce its execution,
isolation and credential requirements.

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
2. **Check the Agent's grant.** Before preparing Channels, repository
   access or credentials, OCC calls `authorize` to check the program grant.
   OCC locks the Namespace to recheck deploy permission and the Agent
   to confirm it still uses the validated Configuration.
3. **Verify the effective settings.** After Model Provider rendering
   and `SandboxDriver.configureAgent`, Compute compares the final settings
   with the approved values. Any mismatch in the engine, models, workspace
   path, tool policy, protected network ranges or credential recipients
   blocks deployment.

**Named Model Providers.** On save and deploy, the Harness integration
and Compute use the same provider snapshot approved by OCC.

- The program's `renderModelProvider` translates the snapshot into native Harness
  settings. OCC rejects named providers if the program lacks this method.
- Compute builds `harness.configuration` in the Driver's format. The
  [Kubernetes reader](../../apps/controller/src/drivers/compute/model-provider.ts)
  accepts only the `modelProvider` key, so program selection stays separate.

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

Recovery from retained state requires the original store. The Harness
decides whether it can resume an interrupted submission. Reusing a
[conversation label](../../docs/reference/agent-http-chat.md#conversations-and-execution)
submits a new turn. It does not resume the interrupted one.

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
- After authorization, OCC returns `501` for chat, files or Automations
  if the program lacks support or the operator omitted the operation
  from the active revision.
- An enabled operation returns `503` if its handler is unavailable.
  [Chat](../../docs/reference/agent-http-chat.md#availability-and-failures)
  also returns `503` when the revision enables chat but Compute disables
  the endpoint.
- [Native UI](../../docs/reference/agent-native-admin.md) discovery keeps
  its `200` status response.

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

- OCC passes the candidate and its live predecessors to
  `requiresStoppedPredecessors(candidate, predecessors)` at admission.
  The worker refreshes the list and repeats the check before preparation.
- `getChatCompletionsEndpoint` keeps its availability statuses. When chat
  is available, it returns a `ChatTarget` bound to the approved revision.

Within Kubernetes Compute, extend
[`SandboxHarnessRuntime`](../../apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts)
to delegate preparation, staged activation, routing, readiness and cleanup.
Compute or the selected Sandbox provisions the workload and retained
storage, according to the approved placement.

### Chat across Harnesses

OCE's existing chat API remains unchanged. Each Harness integration
can communicate with its Harness using its native protocol. For example,
a standalone Codex integration could connect directly to the app-server
over WebSocket without an HTTP chat wrapper.

In `ProgramDefinition`, set `chat: "http"` for the Chat Completions relay
or register `chat.bind` for a native text handler. Omit `chat` if unsupported.

```ts
interface ChatRoute {
  readonly revisionId: AgentRevision["id"];
  readonly address: string;
}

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

Compute calls `chat.bind` with the approved revision's private route.
The handler obtains credentials from Compute for that revision and
address. Gateway credentials must never reach other hosts. OCC uses the
handler to probe readiness and send turns. If binding fails, chat returns
`503`.

OCC scopes conversation keys to the Agent and caller. The integration
maps each key to its own state. Codex needs a thread ID and stored
history to resume. Pi Durable could look up the conversation in its store.

The native handler rejects unsupported inputs before starting a turn.
OCC encodes text replies as JSON or server-sent events. A stream ending
before `done` counts as interrupted. OCC signals cancellation on disconnect
or loss of access. Cancellation cannot undo tool effects.

## Simplifications

Adding capability flags to the resolver would describe supported
operations but leave shared code responsible for each Harness's settings,
storage requirements and protocols. A separate Compute Driver per
Harness would duplicate workload management. Integrations let Harnesses
supply their own readers, requirements and handlers while sharing Drivers.

## Acceptance Criteria

Verify the following through the API and Console with PostgreSQL,
Kubernetes and real processes.

- **AC-1 — Add a Harness.** Register another Harness on a supported workload
  without editing OCC, Compute or the worker. Deploy it alongside an existing
  Harness and verify each program's settings, credential recipients and route.
  Verify JSON and streaming chat when the workload exposes no HTTP chat
  endpoint. Disconnect before `done` and verify OCC never reports success.
- **AC-2 — Enable operations independently.** Deploy the same program for
  two Agents with chat enabled. Enable files for one. Check Console actions
  and verify caller denials. Expect `501` for files on the other Agent and
  for unsupported Automations on both. Take the file handler offline and
  verify `503` for files while chat continues. Disable the chat endpoint
  and verify `503` for chat.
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
