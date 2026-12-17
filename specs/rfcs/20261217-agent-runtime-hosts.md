---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Support additional Harnesses in OpenClaw Enterprise

**RFC-20261217-agent-runtime-hosts** · Created 2026-12-17

## Summary

Allow two Agents to use the same Harness and execution mode while running
different engines. The OpenClaw Control Plane (OCC) records the program
approved by the Installation in each Agent revision. Compute uses the saved
choice to start the workload and route chat. Existing Agents keep their
deployment and grants.

## Motivation

An operator wants an embedded OpenClaw Gateway on an SSH host to
[start Codex as a local child process](https://github.com/openclaw/openclaw-enterprise/pull/7099).
Today
[model policy](../../packages/occ/src/configured-harness.ts) selects the
deployment Harness. Setting `agentRuntime.id` to `codex` requests a dedicated
deployment that SSH cannot provide. Selecting `openclaw` loses the request
to run Codex.

The [resolver](../../apps/controller/src/composition/production-harness.ts)
approves a Harness ID and mode. Both existing Harnesses
[use the Gateway](../../docs/flows/harness-execution-topology.md) for
sessions and chat. A new Harness might reuse the Gateway with a different
engine, or serve conversations itself.

The **host** owns the conversation and serves chat. The **engine** executes
a turn. A **program** specifies where the engine runs and how the host invokes it.

| Harness and mode                            | Host          | Engine and placement       |
| ------------------------------------------- | ------------- | -------------------------- |
| `openclaw` embedded today                   | Gateway       | OpenClaw in the Gateway    |
| `openclaw` dedicated today                  | Gateway       | OpenClaw in a worker       |
| `codex` dedicated today                     | Gateway       | Separate Codex app-server  |
| `openclaw` embedded on SSH, proposed        | Gateway       | Local Codex child          |
| `openclaw` dedicated on OpenShell, proposed | Gateway       | Claude CLI in the worker   |
| OpenCode, possible dedicated Harness        | Gateway       | Separate OpenCode worker   |
| Standalone Codex, example                   | Codex adapter | Codex child of the adapter |
| Pi Durable, example                         | Pi service    | Pi Durable in the service  |

The same engine can also run under different hosts. For Codex, the Gateway
or a standalone adapter would map OCC conversations to Codex threads.
Each new combination requires explicit Installation approval.

## Proposal

### Resolve the deployment and the engine separately

Keep [`HarnessResolver(id, mode)`](../../packages/occ/src/agent-harness-topology.ts).
The Agent specifies the mode. For an embedded Agent requesting Codex over
stdio, the Configuration reader returns `harnessId: "openclaw"`,
`host: "openclaw"` and `engine: "codex"`. The Installation must still
approve the local program. Codex over WebSocket requires `codex` dedicated.

```ts
interface RuntimeChoice {
  readonly harnessId: string;
  readonly host: string;
  readonly engine: string;
  readonly modelIds: ReadonlySet<string>;
  readonly values: Readonly<OpenClawConfigurationDocument>;
}

interface ExecutionRequest {
  readonly intent: RuntimeChoice;
  readonly harness: RevisionHarnessDescriptor;
  readonly compute: Pick<ComputeDriver, "id" | "implementation">;
  readonly sandbox: Pick<SandboxDriver, "id" | "implementation"> | undefined;
}
```

The Installation supplies these internal operations to OCC.

```ts
interface AgentRuntimes {
  readRuntime(values: Readonly<OpenClawConfigurationDocument>): {
    validateDraft(): void;
    resolve(agent?: ModelPolicyAgent): RuntimeChoice;
  };
  qualify(request: ExecutionRequest): RevisionHarnessDescriptor;
  authorize(
    agent: Readonly<Agent>,
    harness: RevisionHarnessDescriptor,
    development: boolean,
  ): Promise<void>;
  canResume(revision: AgentRevision, use: "prepare" | "serve"): Promise<boolean>;
}
```

1. **Save.** Run `validateDraft()` on each Configuration. Model selection may
   wait for a provider default. Deployment requires `resolve()` to succeed.
2. **Qualify.** Preserve the descriptor for existing combinations. An explicit
   request for a new engine must match exactly one current program for the
   host, mode, models and Drivers. Reject missing or ambiguous matches.
3. **Authorize.** At [deployment](../../packages/occ/src/agent-deployment-admission.ts),
   repeat selection on the locked Agent and Configuration. Check the grant
   for this Namespace, Agent, ServicePrincipal, program and version.
4. **Confirm.** Render model policy from the chosen engine. Copying the
   Harness ID into `agentRuntime.id` would turn the SSH request back into
   OpenClaw. After Configuration and Sandbox changes, repeat qualification
   and check model routes, credential recipients and effective tool policy.
   Allow unrelated changes such as logging. Apply the same rules on
   provisioning and retry.

### Start the approved program

A new selection adds a program name and version to
`harness.configuration.turn`. The Harness version identifies the deployment
contract. The program version pins a particular launch. Changing the
default program has no effect on queued work or active revisions.

Pin the host, engine, placement, transport, artifact identity, credential
recipient and storage requirements. For a child process, the operator
supplies the executable, ordered arguments and child policy. Compute hashes
the same nonsecret inputs it uses to launch the child. Check host tool
restrictions separately. The Gateway can deny a tool without changing
the child command.

Inside [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts),
each host implements the following private interface. Only the Gateway
implementation applies Gateway defaults or requests Gateway credentials.

```ts
interface Host {
  request(harness: RevisionHarnessDescriptor): RequestedProgram;
  bind(revision: AgentRevision): RevisionProgram;
  validateStored?(revision: AgentRevision): void;
}

interface RevisionProgram {
  admit(): string | undefined;
  snapshot(): string | undefined;
  prepare(context?: ComputeRevisionContext): Promise<ComputeReadiness>;
  activate(context?: ComputeRevisionContext): Promise<void>;
  chat(): AgentChatCompletionsResolution;
  images(): Promise<readonly RuntimeImage[]>;
}
```

`request` returns a `RequestedProgram` with `validateAuth` and `resolve` for
credentials and settings. `bind` opens the exact saved version or refuses it.
`admit` and `snapshot` record Compute inputs. `prepare` establishes resources.
`activate` verifies readiness. `images` lists artifacts. `chat` resolves
the host endpoint for OCC.

[OpenCode](https://github.com/openclaw/openclaw-enterprise/issues/8762)
could reuse the model API. It would need a Gateway adapter for its protocol
and a worker with its own identity, storage and model key. For
[Claude Code](https://github.com/openclaw/openclaw-enterprise/pull/5424),
the dedicated OpenShell worker would start the CLI. Only the Sandbox proxy
would resolve its credential placeholder.

### Recover a revision and its conversations

Before replacing a working Agent, the [worker](../../apps/controller/src/worker.ts)
checks the saved program and current grant with `canResume(revision, "prepare")`.
A `resume-only` program accepts existing revisions and refuses new deployments.
Verify the engine and transport before activation. Gateway health alone
cannot establish child readiness. Failure after an exclusive stop can cause downtime.

The host decides whether a conversation can continue. In the proposed
SSH deployment, resuming a Codex thread requires two stores.

```mermaid
---
config:
  htmlLabels: true
  flowchart:
    curve: linear
    nodeSpacing: 18
    rankSpacing: 30
---
flowchart LR
  G["<b>Gateway</b><br/>Select conversation"] -.->|look up| S[("<b>Gateway database</b><br/>Session to thread ID")]
  G -.->|resume by ID| C["<b>Codex child</b><br/>Continue thread"]
  C -.->|read| T[("<b>Codex sessions</b><br/>Thread history")]
  classDef process fill:#EBF3F0,stroke:#7F9D93,color:#2B4038
  classDef store fill:#EDF2F7,stroke:#879AB0,color:#25364A
  class G,C process
  class S,T store
```

The program declares which stores must survive replacement. Compute verifies
their identity and excludes competing writers. The host defines when it can
rebuild context in a new thread. If required history is missing, fail explicitly.

A Pi Durable service could recognize a completed submission by ID. A
conversation label can identify many submissions. OCC must never use
that label to replay a turn.

For Stop and retirement, Compute reads resource ownership from the revision
even if the program is no longer installed. It removes only that revision's
workloads and preserves retained state and successors.

## Interface changes

### APIs

No changes to [HTTP chat](0040-agent-chat-completions.md) or Configuration
syntax. Check `canResume(revision, "serve")` before forwarding and during
streams. Return `503` if unavailable. Interrupt streams on revocation.

### IAM

No changes to IAM actions. Keep exact-Agent `deploy` and `operate`,
Configuration `read` and Source checks. Only an operator can grant program
access. SSH requires private transport, operator sign-in and no Secret bindings.

### Database entities

No schema changes. Store the selection without credentials in
[`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions).
Read older revisions under their original contract.

### Driver contracts

No changes to [Compute Driver operations](../../packages/contracts/src/drivers/compute/index.ts).
Each Driver decides which placements it supports. The public request format
and authenticated transport for independent hosts require separate review.

## Simplifications

A new Harness ID for local Codex would make Drivers recognize another ID
for the same Gateway deployment. A model alone cannot identify the engine.
Separating the choices lets engines share placement and cleanup.

## Acceptance Criteria

- **AC-1.** Deploy two engines under one host, Harness ID, mode and model
  in both registration orders. Run one engine under two hosts. Verify chat,
  allowed and denied tools, credential isolation and rollback.
- **AC-2.** Change the default and draft after queuing. Restart the worker
  during preparation. Confirm the saved program runs. Reject incompatible
  replacements before stopping the predecessor.
- **AC-3.** Replace a Pod and upgrade the program. Check thread identity,
  history and new conversation isolation. Reject missing or substituted stores.
- **AC-4.** Revoke a grant mid-stream. Verify interruption and refusal of
  new turns. Remove the program and confirm Stop releases its workload.

## Delivery and verification

First preserve engine selection through model rendering and verify unchanged
output for existing Agents. Define grant storage and launch checks. Upgrade
all workers to read and release a program before enabling it.
