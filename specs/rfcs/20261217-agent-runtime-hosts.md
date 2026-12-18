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

Each integration declares these properties. The OpenClaw Control Plane
(OCC) checks them against Installation policy and the selected Drivers,
records its decision on each Agent revision and authorizes each use.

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

OCE must distinguish **requirements** from **optional operations**.
If a Harness requires exclusive storage, the Drivers must guarantee it
before deployment. A Harness without a scheduler can still serve chat.

## Proposal

### Architecture and ownership

A trusted integration supplies a Configuration reader, versioned **programs**
and operation handlers. Each program defines what runs and what it requires.
Its **workload type** selects the Driver implementation for launch and cleanup.

OCC approves the program. Compute verifies settings, routes requests and
manages workloads. The Sandbox enforces isolation and manages its resources.

| Harness and mode           | Host → engine       | Execution properties                        |
| -------------------------- | ------------------- | ------------------------------------------- |
| OpenClaw embedded          | Gateway → built-in  | Shared process and storage                  |
| OpenClaw dedicated         | Gateway → OpenClaw  | A separate worker runs inference and tools  |
| Codex dedicated            | Gateway → Codex     | Separate app-server and credential delivery |
| Standalone Codex (example) | app-server → Codex  | Native threads over WebSocket               |
| Pi Durable (example)       | Worker → Pi Durable | Retained store with one writer              |

Retain today's three programs and selection rules.
Defer new Harnesses, workload types, independent host and engine controls
and dynamic loading.

Dashed arrows mark proposed changes.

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

API and worker load identical integrations. OCC selects the reader before
applying defaults. On creation, `readerId` defaults to OpenClaw. Reject
unknown IDs and duplicate registrations.

Before saving a draft or [provisioning request](../../packages/occ/src/agent-provisioning-requests.ts),
`validateDraft` applies the reader's secret field rules, rejects literals
and malformed references, and reports every explicit Credential Source.
New schemas reject unknown fields. `resolve` selects a program from validated
settings. It may return `undefined` only for incomplete drafts, such as
enrollment before model selection. Deployment requires a complete choice.

```ts
interface HarnessIntegration {
  readonly readerId: string;
  readonly programs: readonly ProgramDefinition[];
  validateDraft(values: Configuration["values"]): DraftValidation;
  resolve(values: Configuration["values"], mode: HarnessExecutionMode): RuntimeChoice | undefined;
}

interface DraftValidation {
  readonly credentialReferences: readonly {
    readonly field: string;
    readonly purpose: string;
    readonly source: CredentialSourceReference;
  }[];
}

interface RuntimeChoice {
  readonly readerId: string;
  readonly harnessId: string;
  readonly program: string;
  readonly modelIds: ReadonlySet<string>;
  readonly values: Configuration["values"];
}

interface ProgramDefinition {
  readonly harnessId: string;
  readonly mode: HarnessExecutionMode;
  readonly program: string;
  readonly version: string;
  readonly usage: "current" | "resume-only";
  readonly workload: string;
  readonly storage: { readonly retained: boolean; readonly exclusiveWriter: boolean };
  readonly chat?: "gatewayHttp" | { bind(route: ChatRoute): HarnessChat };
  readonly workspaceFiles?: ControllerWorkspaceFilesAccess;
  readonly automations?: {
    execute(
      revision: Readonly<AgentRevision>,
      command: AutomationCommand,
    ): Promise<AutomationResult>;
  };
  readonly browserUi?: "trustedProxy";
  credentialUses?(
    choice: RuntimeChoice,
    provider: ResolvedModelProvider | undefined,
    plugins: Readonly<Record<string, PluginDeploymentDescription>>,
  ): readonly ProgramCredentialUse[];
  prepareSettings?(
    values: Configuration["values"],
    agent: Readonly<Agent>,
  ): Configuration["values"];
  renderModelProvider?(
    choice: RuntimeChoice,
    provider: ResolvedModelProvider,
  ): Configuration["values"];
}
```

One Harness ID and mode can offer several programs. With Installation and
Driver approval, an embedded Gateway could start Codex locally. Today
Codex requires dedicated execution in OCE.

`AgentRevision.harness` keeps the ID, mode and descriptor version.
`harnessSelection` pins the decision independently of later defaults.

```ts
type AgentCapability = "chat" | "workspaceFiles" | "automations" | "browserUi";

interface HarnessSelection {
  readonly readerId: string;
  readonly program: string;
  readonly programVersion: string;
  readonly workload: string;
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
    harness: RevisionHarnessDescriptor,
    selection: HarnessSelection,
    development: boolean,
  ): Promise<void>;
  canResume(revision: Readonly<AgentRevision>, use: "prepare" | "serve"): Promise<boolean>;
}
```

### Deployment admission and Model Provider rendering

OCC verifies the selected reader and checks the Harness ID and mode
with [`HarnessResolver`](../../docs/reference/harness-execution.md#resolver).
`qualify` requires exactly one current registration matching the reader,
Harness ID, mode and selected program. For named providers, check every
selected model against the catalog. OpenClaw uses its primary model for
[credential presets](../../apps/controller/src/composition/model-credential-presets.ts).

Before [deployment](../../packages/occ/src/agent-deployment-admission.ts),
OCC checks Compute and the selected Sandbox against the program's workload,
isolation, network, storage and readiness requirements. Unsupported Channels,
plugins, tool approvals, repository access or credential delivery block deployment.

OCC calls `authorize` before preparing credentials, Channels or repository
access. Under lock, OCC rechecks deploy permission, Agent settings and
Configuration generation before queuing.

The integration and Compute share an approved [Model Provider](../../apps/controller/src/drivers/compute/model-provider.ts)
snapshot. Named providers require `renderModelProvider`.
After rendering and `SandboxDriver.configureAgent`, `prepareSettings`
applies native defaults. Reserve Gateway defaults for Gateway programs.
Compute requalifies the final settings and rejects changes to the approved
program, executables, models, workspace, tools, protected networks or
recipients.

[Compute](../../packages/occ/src/deployment-revision.ts) records approval and
launch inputs in `compute.admission` and `compute.runtimeInputs`, separately
from `harness.configuration`. Pin image digest, command, store identity
and network policy. Registration binds program versions to launch
specifications. Compute verifies the final launch, including
[hook contributions](../../apps/controller/src/drivers/compute/lifecycle-hooks.ts),
before starting workloads. Reject unauthorized commands, routes and
environment overrides.

### Credentials from configuration to execution

Before persistence, OCC checks each Source's Namespace, readiness and the
caller's `operate` permission. Repeat at provisioning, deployment and
retry before writes or credential release.

Readers never receive resolved secrets. Explicit references must match
Agent bindings when assigned. A field using the Agent's `harnessAuth`
inherits its approved account without duplicating the Source reference.

`credentialUses` declares each managed consumer,
its purpose and affected operations. Editable settings cannot grant access.
OCC matches each use to one binding and checks Source grants,
Connection Templates, [plugin policy](../../packages/contracts/src/drivers/plugin/deployment.ts)
and Installation limits.

```ts
interface ProgramCredentialUse {
  readonly purpose: string;
  readonly consumer: DeploymentCredentialBinding["consumer"];
  readonly operations: readonly AgentCapability[];
  readonly required: boolean;
  readonly projection: DeploymentCredentialBinding["projection"];
  readonly injectionPolicy: DeploymentCredentialBinding["injectionPolicy"];
}
```

OCC pins client requirements and [bindings](../../packages/contracts/src/credential-deployment.ts)
on the revision without secrets. Projections name environment variables.
Engines sharing a Source can require different executables, variables
and allowed requests. Each gets its own authorized binding.

For placeholder delivery, the Sandbox and Credential Proxy allow substitution
only for the approved executable, destination, protocol, path, tool and
header. Refuse undeclared clients, ambiguous bindings or isolation a shared
process cannot provide.

Startup delivery retains its recipient checks. Persist the exact workload
identity before release. Retry attachment and removal idempotently.

During [withdrawal](../../docs/reference/credential-sources/withdrawal.md),
pause new OCC operations that might use a pending binding, including
chat that initializes tools. Assume access unless isolation is guaranteed.
Existing and background work may retain access. After confirmed removal,
block listed operations if `required`. Otherwise continue without that client.
Exclude pending and revoked bindings from refresh and redelivery.

### Enable operations per Agent

- **Support.** Programs must supply or reuse a handler for each supported
  operation. Automations require scheduling, execution and run history.
  Handlers share [command and result](../../apps/controller/src/gateway/automations-client.ts)
  types. Never retry uncertain writes. Browser access requires the
  existing trusted proxy contract.
- **Enablement.** OCC rejects unsupported or forbidden `requestedCapabilities`
  at deployment. Omission preserves built-in defaults and leaves new
  operations off. An empty list disables all optional operations.
- **Permission.** Authorize each caller on the Agent before dispatching
  against `activeRevisionId`. Bind handlers to that revision.
  Recheck native sessions on cutover or revocation.
- **Availability.** A missing handler affects only its operation. Never fall
  back to another Harness.

Capabilities control the OCC API and Console. Omitting Automations leaves
native jobs running and visible to native administrators. If policy forbids
native use, enforce that restriction within the runtime or refuse deployment.

### Run, replace and stop

`canResume` verifies the saved program, authority and launch inputs before
preparation, activation and service. Fail closed. Only existing revisions may
use `resume-only` versions.

**Chat readiness.** Probe enabled chat with live routing and authentication
without starting a turn. Verify candidate identity or exclusive endpoint
ownership. A predecessor response cannot prove readiness.

- **Staged.** Start the candidate, probe its private route, then switch
  traffic. Preserve the serving revision on failure when isolation permits.
- **Shared Gateway.** Gate chat before activation changes the shared route.
  Start the candidate, verify its endpoints and probe before admitting chat.
  First deployment starts with the gate closed. Failure leaves chat
  unavailable until a verified activation or rollback.

Recheck ownership at cutover. Block stale workers and routes across
replicas. An active revision ID alone cannot prove readiness.

**Storage and recovery.** If either revision requires exclusive access to
a shared store, confirm the previous writer stopped before preparation.
Recovery rejects missing, substituted or incompatible stores, even under
the same name. The integration specifies recovery triggers and observable
results. Recheck authority before resuming work. Reusing a
[conversation label](../../docs/reference/agent-http-chat.md#conversations-and-execution)
starts another turn. A lost reply leaves tool effects uncertain.

**Cleanup.** Save resource ownership independently of program availability.
Authorized Stop and retirement verify ownership and termination even after
unregistration. Missing evidence blocks success. Stop retains durable
stores. Agent deletion releases owned stores.

## Interface changes

### APIs

- [Configuration creation](../../packages/occ/src/configuration-operations.ts)
  and inline provisioning accept optional `readerId`. Preserve it across
  reads, edits and retries. Reject changes. Never apply OpenClaw editor
  hints to other schemas. Revalidate expanded Presets and edits. Refuse
  unsupported readers before mutation. Require compatible programs for
  device login, workspace setup and authenticated discovery.
- Agent creation, editing and provisioning accept
  `requestedCapabilities?: readonly AgentCapability[]`. List and detail
  expose `activeCapabilities` from the serving revision. Hide actions for
  stopped Agents or unreadable revisions. Keep selections, launch inputs
  and routes private. Update schemas, Console and CLI.
- After authorization, chat, files and Automations return `501` when
  unsupported or omitted and `503` when enabled but unavailable, including
  disabled chat endpoints. [Native UI discovery](../../docs/reference/agent-native-admin.md)
  retains its `200` status response.

### IAM

**Caller permissions.** Preserve Agent `deploy`, Configuration `read` and
Credential Source checks. File reads require Agent `read`. Chat and file
writes require `operate`. [Automations](../../docs/reference/agent-automations.md)
require a human session with `operate`. Native UI requires a human session
with `operate` for chat or `administer` for administration.

Keep existing approvals. New programs require explicit Installation
approval independent of caller permissions. Defer version-specific IAM grants.

### Database entities

- Store requested operations per Agent, independent of its Configuration.
- Add nullable `reader_id` to
  [`configurations`](../../docs/reference/cheatsheets/database-entities.md#configurations).
  Track Source dependencies transactionally. Block deletion while referenced.
  Reconcile partial Driver writes before releasing dependencies.
  Fingerprint provisioning inputs including reader and requested operations.
  Preserve authorized program versions across retries.
- Version [`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions)
  and update its key constraints for the format version and `harnessSelection`.
- Replace Harness ID checks for model and repository credentials with
  checks on approved delivery methods and recipients.

### Driver contracts

[Configuration](../../packages/contracts/src/drivers/configuration/index.ts)
Drivers preserve reader identity, ownership and size checks.
[Sandbox](../../packages/contracts/src/drivers/sandbox/index.ts) and
[Plugin](../../packages/contracts/src/drivers/plugin/index.ts) Drivers
check placement and tool policy against the selected program.
Catalogs shown before selection are advisory. Check the exact program
before granting access.

[Compute Drivers](../../packages/contracts/src/drivers/compute/index.ts) revise two methods.

- `requiresStoppedPredecessors(candidate, predecessors)` compares live
  stores at admission and again before preparation. Reject uncertain
  writer ownership.
- `getChatCompletionsEndpoint` keeps its availability statuses and returns
  a `ChatTarget` bound to the approved revision when available.

Kubernetes delegates lifecycle and routing to the registered
[workload implementation](../../apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts).
Reserve Gateway credentials, enrollment and callbacks for Gateway programs.
Check manual credential operations against program and history. Use saved
ownership for status, policy reconciliation, retries and release.

OCC audits each operation. [Runtime events](../../packages/contracts/src/runtime-audit.ts),
logs and message retrieval need an approved source and redaction rules.
Withhold unrecognized content. Refuse placements missing mandatory evidence.

### Chat across Harnesses

Keep the public chat API. Only `gatewayHttp` uses the Gateway relay.
Other programs use `chat.bind` for authenticated handlers, including
HTTP and WebSocket.

```ts
interface ChatRoute {
  readonly revisionId: AgentRevision["id"];
  readonly address: string;
}

type ChatTarget =
  | (AgentChatCompletionsEndpoint & { readonly kind: "gatewayHttp" })
  | { readonly kind: "bound"; readonly handler: HarnessChat };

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

Compute verifies workload identity before binding credentials. Rebind on
replacement. OCC checks the target kind against the approved program.
Only verified Gateways receive Gateway keys. Never reuse chat credentials
for outbound clients. For bound handlers, OCC labels JSON and streaming
responses with `model: "agent"`.
Retry probes only. OCC [forwards each turn once](../../docs/flows/agent-http-chat.md).

OCC scopes conversation keys to the Agent and caller. Integrations
promising continuity must retain both native state and its mapping.
Reject unsupported inputs before execution. OCC audits JSON and streaming
responses, rechecks access during delivery and signals cancellation
on disconnect or revocation. Withhold further output after revocation.
Missing `done` means interruption. Cancellation cannot undo tool effects.

## Simplifications

Resolver flags leave shared code interpreting native settings and protocols.
One Compute Driver per Harness duplicates lifecycle management.

## Acceptance Criteria

Test with the API, Console, PostgreSQL, Kubernetes and real processes.
Additional Harnesses are fixtures.

- **AC-1 — Add a Harness.** Register another Harness on an existing workload
  without editing OCC, Compute or the worker. Deploy both Harnesses.
  Verify settings, credential recipients and routing. Test JSON and
  streaming chat without an HTTP chat endpoint.
  Confirm an independent HTTP target never receives Gateway credentials.
  Disconnect before `done` and verify OCC never reports success.
- **AC-2 — Enable operations independently.** Enable chat for two Agents
  sharing a Configuration and mode. Enable files for only one. Check Console
  visibility, caller denials, omitted files (`501`) and unavailable files
  (`503`) while chat works. Enable native UI without Automations. Verify
  OCC returns `501` to an authorized operator while a native administrator
  can see existing jobs.
- **AC-3 — Preserve state.** Restart a durable Harness and verify conversation
  continuity on the original store. Reject a missing store or second writer.
  Stop the exclusive writer before switching to shared access. Where
  recovery is promised, trigger it and check the documented result.
  Verify that reusing a conversation label starts a fresh turn.
- **AC-4 — Enforce selection.** Test two programs under one ID and mode
  with one Model Provider in both registration orders. Verify native
  rendering. Reject program or executable swaps, duplicate current versions,
  incompatible Sandboxes and policy drift. Test cold start and failed staging.
  A healthy predecessor must never satisfy an unready embedded replacement's
  probe. Refuse traffic to the wrong revision.
- **AC-5 — Upgrade and remove.** Upgrade with queued and serving revisions.
  Revoke access during chat. Verify cancellation and audit. Remove the
  integration and verify authorized Stop removes only owned workloads.
  Refuse rollback to workers unable to clean up surviving revisions.
- **AC-6 — Enforce credential policy.** Reject literals and unauthorized
  references before persistence. Admit an authorized reference. Revoke access
  while queued and verify no release. Verify approved model and plugin
  requests, denied substitutions and rotation across shared Sources.
  Pending withdrawal must block affected operations. After optional
  removal, verify model-only chat.
- **AC-7 — Preserve existing Agents.** Compare built-in launches, setup,
  credentials, Channels, plugins, files and repository policies with and
  without an additional integration. Exercise provisioning retries, status,
  logs, audit redaction, policy edits and cleanup. Refuse unsupported
  combinations before releasing credentials or launching workloads.

## Delivery and open decisions

Update constraints and readers before new writes. Require worker support
for queued work and cleanup through upgrades and rollback.
Legacy revisions omit `activeCapabilities` and preserve existing behavior.
Reject missing or malformed selections in new records.

The implementation plan must specify route authentication and storage
ownership. Acceptance criteria remain unverified.
