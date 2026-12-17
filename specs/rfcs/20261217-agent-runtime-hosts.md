---
status: Proposed
implementation_status: Not implemented
author: miguelbranco80
---

# Support additional Harnesses in OpenClaw Enterprise

**RFC-20261217-agent-runtime-hosts** · Created 2026-12-17

## Summary

OpenClaw Enterprise (OCE) supports OpenClaw and Codex Harnesses. Both
require the OpenClaw Gateway for sessions and HTTP chat. Adding a Harness
to the [production resolver](../../apps/controller/src/composition/production-harness.ts)
still leaves deployment and routing dependent on Gateway configuration.

Let an Installation register the program that serves conversations (the
**host**) and the runtime that executes turns (the **engine**) for each
supported Harness and execution mode. OpenClaw Control Plane (OCC) saves
the selection in the Agent revision. Compute uses it to start the workload
and resolve the chat endpoint. Existing Agents keep their Gateway.

## Motivation

[Deployment admission](../../packages/occ/src/agent-deployment-admission.ts)
resolves the Harness from native OpenClaw model policy. The
[revision](../../packages/contracts/src/index.ts) records its ID, version
and mode. [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
uses Gateway settings to resolve `getChatCompletionsEndpoint` even when a
separate app-server executes every turn.

Three cases expose different requirements.

- [OpenCode](https://github.com/openclaw/openclaw-enterprise/issues/8762)
  would retain Gateway sessions. It speaks neither the Codex app-server
  protocol nor the OpenClaw node protocol. Supporting it requires a new
  worker protocol even with an existing model provider.
- **Standalone Codex** could use the same engine as dedicated Codex.
  An authenticated adapter would map OCC conversations to Codex threads
  and drive the app-server over stdio. Only the Gateway deployment needs
  Gateway credentials.
- **Pi Durable** could reopen a committed submission after a server
  restart. Compute must recover the correct volume. The service checks
  its own records to decide whether the turn completed or can resume.

The [SSH Codex proposal](https://github.com/openclaw/openclaw-enterprise/pull/7099)
and [dedicated Claude Code proposal](https://github.com/openclaw/openclaw-enterprise/pull/5424)
also distinguish the turn runtime from deployment. Both retain the Gateway.
This RFC defines the integration contracts. It does not enable a new Harness.

## Proposal

### Resolve the requested runtime in OCC

Keep [`HarnessResolver(harnessId, executionMode)`](../../packages/occ/src/agent-harness-topology.ts).
The settings reader maps a host and engine to a Harness ID. The resolver approves
the ID and version for the Agent's execution mode. New IDs require an
installed implementation.

| Harness ID                   | Mode                      | Host               | Engine   |
| ---------------------------- | ------------------------- | ------------------ | -------- |
| `openclaw`                   | `embedded` or `dedicated` | OpenClaw Gateway   | OpenClaw |
| `codex`                      | `dedicated`               | OpenClaw Gateway   | Codex    |
| `standalone-codex` (example) | `dedicated`               | Codex adapter      | Codex    |
| `pi-durable` (example)       | `dedicated`               | Pi Durable service | Pi       |

OCC selects the reader by Configuration kind before applying defaults.
The controller supplies the following internal contracts at startup.

```ts
type Settings = Readonly<OpenClawConfigurationDocument>;

interface RuntimeChoice {
  readonly harnessId: string;
  readonly host: string;
  readonly engine: string;
  readonly modelIds: ReadonlySet<string>;
  readonly values: Settings;
}

type ReadRuntime = (values: Settings) => {
  validateDraft(options?: ConfigurationValidationOptions, agent?: ModelPolicyAgent): void;
  forAgentSave(input: {
    namedProvider: boolean;
    planned: boolean;
  }): (RuntimeChoice & { readonly hasModel: boolean }) | undefined;
  resolve(agent?: ModelPolicyAgent): RuntimeChoice;
  validateDeployment(): void;
  prepare(admitted: Settings, logging?: LoggingLevel): PreparedConfiguration;
};

interface PreparedConfiguration {
  readonly values: Settings;
  validateHost(compute: Pick<ComputeDriver, "validateGatewaySettings">): void;
  forRevision(agentName: string): Settings;
}

interface AgentRuntimes {
  readonly readRuntime: ReadRuntime;
  independentOfGateway(harness: RevisionHarnessDescriptor): boolean;
  authorizeGatewayCredentials(agent: Readonly<Agent>): Promise<void>;
  authorize(
    agent: Readonly<Agent>,
    harness: RevisionHarnessDescriptor,
    development: boolean,
  ): Promise<void>;
}
```

Configuration save calls `validateDraft`. Agent save calls `forAgentSave`,
which can defer selection during provider enrollment. Deployment requires
a complete result from `resolve`.

After Sandbox configuration, OCC calls `prepare`, checks the original
document with `validateDeployment` and resolves the prepared values again.
`requireSameRuntime` rejects changes to the Harness ID, host or engine.
OCC checks the effective model policy and authentication, calls
`validateHost` and saves `forRevision(agent.name)`. Only the OpenClaw
reader applies Gateway defaults and calls `validateGatewaySettings`.

### Bind a program to each revision in Kubernetes Compute

Compute selects a `Host` by Harness ID. `request` validates the proposed
deployment before a revision exists. `bind` takes one revision and derives
subsequent operations from its saved inputs.

```ts
interface Host {
  request(harness: RevisionHarnessDescriptor): RequestedProgram;
  bind(revision: AgentRevision): RevisionProgram;
  validateStored?(revision: AgentRevision): void;
}

interface RequestedProgram {
  validateAuth(
    auth: HarnessAuthSnapshot | PlannedModelAuth,
    values: OpenClawConfigurationDocument,
    secrets?: SecretBindings | null,
  ): void;
  resolve(
    auth: HarnessAuthSnapshot,
    values: OpenClawConfigurationDocument,
    preset?: SourceProviderPresetId | "builtin_codex",
  ): Readonly<Record<string, unknown>>;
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

The [Compute Driver](../../packages/contracts/src/drivers/compute/index.ts)
delegates its existing operations as follows.

| Compute operation                                    | Implementation                                                                                                                                  |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `validateHarnessAuth`, `resolveHarnessConfiguration` | `request(harness).validateAuth(...)` and `.resolve(...)` validate the binding and return immutable launch settings without starting a workload. |
| `admitRevision`, `snapshotRuntimeInputs`             | `bind(revision).admit()` and `.snapshot()` return the private admission record and runtime inputs. Both are side-effect free.                   |
| `prepareRevision`, `activateRevision`                | `prepare` creates or verifies the workload. `activate` checks the same workload is ready.                                                       |
| `getChatCompletionsEndpoint`, `getRuntimeImages`     | `chat` resolves a private endpoint. `images` reports observed images. Neither starts a workload.                                                |

A Gateway integration supplies the worker launch and turn protocol.
Independent services can share one Kubernetes `Host` implementation.
The Installation supplies one profile per supported version.

```ts
interface ServiceProfile {
  readonly host: string;
  readonly version: string;
  readonly engine: string;
  readonly model: string;
  readonly image: string;
  readonly storage: "retained" | "ephemeral";
  readonly usage: "current" | "resume-only";
}
```

Require an image digest and at most one current version per host.
`validateStored` compares the saved launch with that version's profile.
Only `current` admits new deployments. Compute owns the workload and
storage claim. The service receives no cluster credentials.

### Authorize deployment, continuation and release separately

```ts
interface ServiceScope {
  readonly namespaceId: string;
  readonly agentId: string;
  readonly servicePrincipalId: string;
}

interface StateIdentities {
  find(owner: ServiceScope): Promise<string | undefined>;
  bind(owner: ServiceScope, identity: string): Promise<string>;
}

type RuntimeUse = "admit" | { readonly revisionId: string };

interface ServiceAuthority {
  readonly retainedState?: StateIdentities;
  permits(
    scope: ServiceScope,
    target: "gateway" | Pick<ServiceProfile, "host" | "version">,
    use: RuntimeUse,
  ): Promise<boolean>;
  route(revision: AgentRevision): string | undefined;
}
```

OCC calls `AgentRuntimes.authorize` during deployment. The service
implementation checks `permits(scope, target, "admit")`.
Before stopping a predecessor, the worker calls `canResume(revision)`
to verify the stored version and permission for `{ revisionId }`. OCC
rechecks the serving revision during chat. An operator can close a version
to new deployments while an existing Agent continues to use it.

For retained storage, `StateIdentities.bind` records the first volume
claim UID atomically. Recovery compares `find(scope)` with the live UID.
A missing or replaced claim blocks recovery. Require a single writer.

`deactivateRevision`, `stopRevision` and `retireRevision` call `release`
independently of `Host.bind`. Compute verifies the saved owner against
live resources, even after the operator removes the registration. Unknown
ownership blocks cleanup. Preserve the successor and any retained volume.

## Interface changes

### APIs

Add an `agent-runtime` [Configuration](../../docs/reference/configuration.md)
kind for selecting an installed host, engine and model. Reject unknown
selections, executable paths, images, mounts and URLs. Existing `agent`
documents retain their meaning, including `agentRuntime.id: codex`.

Keep [`POST /agents/:agentId/chat`](0040-agent-chat-completions.md).
For a service, `chat()` combines `ServiceAuthority.route(revision)` with
the saved model. The host authenticates OCC for that revision and accepts
Chat Completions requests. Preserve JSON, streaming and access rechecks.
The scoped `user` label identifies a conversation, so OCC cannot use it
to deduplicate submissions. Never replay a turn automatically. Return
`501` for unsupported operations and `503` for an unavailable workload.

### IAM

No new IAM actions. Keep exact-Agent `deploy` and `operate`, Configuration
`read` and model Source checks. Manual provisioning calls
`authorizeGatewayCredentials(agent)` even before the first deployment.

### Database entities

Allow the new Configuration kind. Save the resolved selection and launch
settings in [`agent_revisions.admitted_spec`](../../docs/reference/cheatsheets/database-entities.md#agent_revisions).
Persist retained volume identity separately from the Pod. Leave conversation
and recovery records with the host, consistent with [RFC-0043](0043-native-restart-recovery.md).

### Driver contracts

Configuration Drivers preserve the kind. Skip Compute's
`requiresAgentRuntimeCredentials` check only when `independentOfGateway`
verifies a known service launch. Reject unsupported Compute and Sandbox
combinations at admission. The program interfaces stay private to
Kubernetes Compute.

## Simplifications

One Compute Driver per Harness would duplicate placement, routing and cleanup.
A mandatory Gateway would duplicate session management for independent
services. Reuse the existing resolver, revision and Compute operations.

## Acceptance Criteria

- **AC-1.** On Kubernetes with PostgreSQL, deploy two engines under one
  host and one engine under two hosts. Verify HTTP chat, streaming, follow-up
  turns and credential isolation with a live provider.
- **AC-2.** Reject changed Sandbox selections and unapproved deployments
  before creating resources. Revoke access during a stream and verify closure.
- **AC-3.** Reject an incompatible replacement while the predecessor
  continues serving. In a second deployment, exhaust quota after the
  predecessor stops. Verify `503` until the same deployment succeeds.
- **AC-4.** Remove the registration and request Stop. Verify the Deployment
  and Pods disappear. Retry cleanup after replacement without affecting it.
- **AC-5.** Replace a Pod with retained state. Reject a different claim
  with the same name. For a host supporting replay, recover a committed
  submission by ID without a new model call.

## Delivery and verification

A local Kubernetes prototype ran standalone Codex and Pi Durable with
scripted models and a local relay. A committed Pi submission survived Pod
replacement without another model call. An older worker reported Stop
while the Pod remained Ready. The proposed Configuration kind, production
transport, credential delivery and live inference remain unverified.

First route existing OpenClaw deployments through the reader and program
interfaces. Before enabling new writes, require every eligible worker to
support release. The implementation plan must specify grant storage and
qualify AC-1 through AC-5.
