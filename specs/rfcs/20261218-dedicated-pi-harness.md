---
status: Proposed
implementation_status: Not implemented
author: rrbanda
---

# Proposal: Admit a dedicated Pi harness

- **ID:** RFC-20261218-dedicated-pi-harness
- **Created:** 2026-12-18
- **Last updated:** 2026-12-21
- **RFC PR:** https://github.com/openclaw/openclaw-enterprise/pull/8928
- **Implementation plan:** `specs/plans/20261218-dedicated-pi-harness.md`, added by the implementation in [#8937](https://github.com/openclaw/openclaw-enterprise/pull/8937). See the [amendment](#amendment-implementation-decisions).
- **Related:** [Harness execution](../../docs/reference/harness-execution.md#supported-topology), [development mode](../../docs/reference/agents/deployment.md#development-mode), [model providers](../../docs/reference/drivers/kubernetes-compute/model-provider.md)

<a id="problem-and-decision"></a>

## Summary

Admit Harness id `pi` for dedicated Kubernetes execution. The gateway stays the Agent front door. Kubernetes Compute starts a separate Pi workload in the tenant namespace. That workload runs Pi and a network listener. The gateway sends each turn to the listener. Pi calls the model with the Installation provider already admitted for dedicated Codex and Embedded OpenClaw. Embedded Pi, a Sandbox Driver, and a plugin catalog for `pi` stay refused.

## Motivation

A deployer can select OpenClaw or dedicated Codex. [`openClawProgram`](../../apps/controller/src/drivers/compute/openclaw-program.ts) returns `gateway` for embedded `openclaw`, `native-worker` for dedicated `openclaw`, and `codex-app-server` for dedicated `codex`. Every other pair returns `undefined`, and admission refuses the deployment. [`configured-harness`](../../packages/occ/src/configured-harness.ts) accepts `agentRuntime.id` `openclaw` or `codex`.

Pi does not speak the Codex app-server protocol or the OpenClaw node protocol. The [acpx Pi profile](https://github.com/openclaw/acpx/blob/main/agents/Pi.md) starts `pi-acp`. That adapter speaks ACP JSON-RPC 2.0 over stdio and launches `pi --mode rpc` ([pi-acp](https://www.npmjs.com/package/pi-acp)). Stdio stays inside one Pod. It cannot connect the gateway Pod to a Pi Pod.

Upstream OpenClaw can spawn that adapter inside the OpenClaw process. The spawn uses Pi's own sign-in on the computer that runs OpenClaw. This repository does not admit that spawn as a Harness id, and it does not render the Installation provider into Pi's configuration.

<a id="scope"></a>

## Goals

- A caller with `deploy` on the Agent and `read` on its Configuration can deploy dedicated `pi` on Kubernetes Compute, with development mode on and no Sandbox Driver.
- The Agent revision stores harness id `pi` and mode `dedicated`.
- The model binding does not place the model credential on the gateway. Direct delivery places a static Source on the Pi workload.
- Admission refuses the deployment before it queues work when the pair is embedded `pi`, a Sandbox Driver is selected for `pi`, the Configuration selects an unsupported runtime id, or the runtime selection conflicts with the execution mode. The deploy request has no separate Pi selector. Admission derives the Harness from the Configuration. A valid dedicated Codex deployment and a valid OpenClaw deployment still succeed.
- One model turn uses the admitted Installation provider. The protocol stays `openai-responses` or `openai-completions`. The `baseUrl` stays that provider's HTTPS URL. [`normalizeOpenAiBaseUrl`](../../apps/controller/src/drivers/openai-endpoint-url.ts) keeps a host-root path and a path such as `/v2`. This RFC does not require the path to end in `/v1`.

## Non-goals

- OpenShell, Strands Box, and any change to `supportsHarnessExecutionMode`.
- `PluginDriver.harnessId` and `PLUGIN_CATALOG_HARNESSES`. A plugin catalog request for `pi` stays rejected.
- A new Installation protocol literal.
- Gateway runtime audit for Pi. `runtime_source` accepts only `openclaw` and `codex` in [`migrations/0110_runtime_audit.sql`](../../migrations/0110_runtime_audit.sql).
- A Console control that lists Pi. The acceptance caller is the deploy API.
- Spawning Pi through `acpx` inside the OpenClaw Harness.

<a id="design"></a>

## Proposal

OCC admits the revision. Kubernetes Compute starts the gateway and the Pi workload and stops both when the revision is replaced. The Pi workload owns the Pi process and the listener. The gateway owns the session and sends the turn to the listener.

`openClawProgram` gains one pair: id `pi`, mode `dedicated`, program `pi-acp`. `pi-acp` names that program. The Harness id remains `pi`. Any other `pi` pair still returns `undefined`.

The selected model uses the Installation provider. Dedicated Codex and Embedded OpenClaw already use that default. Pi may use `openai-responses` or `openai-completions` as stored on the provider. Codex still requires Responses. The implementation plan maps `protocol`, `baseUrl`, and the credential into Pi's current provider configuration. This RFC does not choose Pi setting keys. Pi's adapter documents that Pi is configured separately for providers and API keys.

The listener is new. The Pi workload runs it beside `pi`. The listener accepts a turn from the gateway over the cluster network and bridges that turn to Pi with `pi-acp` on stdio. The plan may select `pi --mode rpc` instead when that bridge is smaller and still carries the turn, the tool events, and a failure. The gateway does not start Pi in the gateway Pod.

Kubernetes Compute binds that gateway to the Pi workload for the exact Agent and the selected Agent revision. The Pi Service selectors carry the Namespace, the Agent, and that Agent revision. The gateway network policy admits only that revision's listener ports. Dedicated Codex already uses this selector boundary for its app-server path. A reachable address in the tenant namespace is not identity.

The listener rejects a turn before it starts Pi when the caller is missing or is not the gateway bound to that Agent revision. [Runtime trust](../../docs/design/access.md#runtime-trust-across-targets) requires each peer to verify its exact Agent-owned counterpart and the admitted route binding. The implementation plan chooses the wire check. This RFC does not choose the byte protocol.

Direct delivery places the static model Source on the Pi workload only. [Development mode](../../docs/reference/agents/deployment.md#development-mode) is required: dedicated execution without a Sandbox already requires that opt-in, and a Harness that receives the model key requires it as well. One Yes is enough. Credential Proxy stays out of this RFC. The placement that keeps development mode off is sandboxed OpenShell with Credential Proxy, which this RFC does not add.

Admission refuses an unsupported pair with the existing configuration or deployment error, before the worker creates Pods. A listener that is not serving fails the revision ready check. The Agent stays unavailable until a later revision becomes ready or the operator stops it. Stop deletes the Pi workload with the revision.

### Architecture

The diagram is the proposed path. Dashed arrows are not implemented. Solid workload separation for Codex and OpenClaw is described in [Harness execution](../../docs/reference/harness-execution.md#supported-topology) and is not drawn here.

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
    nodeSpacing: 28
    rankSpacing: 32
    padding: 14
---
flowchart TB
  Caller["<b>Deployer</b><br/>Deploy dedicated pi"]
  Admit["<b>OCC admission</b><br/>id pi, dedicated"]
  Gateway["<b>Gateway Pod</b><br/>Session front door"]
  Listener["<b>Pi listener</b><br/>Network turn bridge"]
  Pi["<b>Pi process</b><br/>Model turn and tools"]
  Caller -.->|deploy| Admit
  Admit -.->|start| Gateway
  Admit -.->|start| Listener
  Gateway -.->|turn| Listener
  Listener -.->|stdio| Pi
  classDef actor fill:#F1EEF5,stroke:#A091AD,color:#3A3243,stroke-width:1px
  classDef gate fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  classDef pending fill:#F3F4F6,stroke:#98A2AE,color:#44505F,stroke-width:1px,stroke-dasharray:4 4
  class Caller actor
  class Admit gate
  class Gateway,Listener,Pi pending
  linkStyle default stroke:#8B949E,stroke-width:1px
```

### Request lifecycle

Proposed sequence. No step in this diagram runs on main today.

```mermaid
sequenceDiagram
  participant Deployer
  participant OCC
  participant Gateway
  participant PiWorkload as Pi workload
  Deployer->>OCC: Deploy dedicated pi
  alt Admission accepts
    OCC->>Gateway: Start the gateway
    OCC->>PiWorkload: Start Pi and the listener
    Gateway->>PiWorkload: Send a turn
    alt Caller is the bound gateway for this revision
      PiWorkload-->>Gateway: Model reply or tool result
      Gateway-->>Deployer: Session response
    else Caller is missing or names another revision
      PiWorkload-->>Gateway: Refusal before Pi runs the turn
    end
  else Admission refuses
    OCC-->>Deployer: Refusal before any Pod starts
  end
```

## Interface changes

### APIs

No new HTTP operation. Plugin catalog requests stay limited to `openclaw` and `codex` through [`PLUGIN_CATALOG_HARNESSES`](../../packages/contracts/src/api/common.ts). A catalog request with harness id `pi` stays rejected by that schema.

### IAM

No changes. Deployment still requires `deploy` on the exact Agent and `read` on its Configuration.

### Database entities

The Agent revision already stores the harness id as a string. This RFC does not insert Pi rows into `occ.gateway_runtime_audit_grants` or `occ.gateway_runtime_audit_replay_verifiers`.

`agent_revisions_credential_deployment` allows a `credential_source` snapshot for embedded OpenClaw without startup, or for dedicated Codex with startup. Dedicated Pi with a static Source uses that same dedicated startup snapshot. The constraint gains that case and stays `NOT VALID`, so existing rows are not rewritten. The snapshot stays one static Source, no Connection Template, `harness_auth.method` `credential_source` with `startup`, and the existing Namespace check. A staged `credential_deployment` stays refused for Pi. Admission checks the Source and the Namespace before the worker starts Pods.

### Driver contracts

- `openClawProgram` accepts dedicated `pi` and returns `pi-acp`. That is required resolver behavior. [`resolveApprovedHarness`](../../apps/controller/src/composition/production-harness.ts) follows that function.
- `agentRuntime.id` accepts `pi` for that dedicated deployment.
- `startupModelSourceAuth` accepts dedicated `pi` when the snapshot is a static credential Source with startup. Embedded `pi` stays excluded.
- `PluginDriver.harnessId`, `PLUGIN_CATALOG_HARNESSES`, and [`supportsHarnessExecutionMode`](../../packages/contracts/src/drivers/sandbox/index.ts) stay unchanged. Admission refuses a Sandbox Driver for `pi` before it queues work. OpenShell and Strands Box keep their current Harness checks.
- Kubernetes Compute starts the Pi workload and the gateway uses the listener. That is new required Compute behavior for this Harness pair.

## Simplifications

Spawning Pi with `acpx` inside the OpenClaw Harness avoids a new id, a listener, and these contract edits. The process then shares the OpenClaw Pod, and Pi keeps its own sign-in. That result is a session inside OpenClaw, which is outside the goal of a dedicated Harness id. No infrastructure simplifications.

## Acceptance Criteria

- **AC-1 — Deploy:** Given a deployer who can deploy the Agent, a ready Namespace, Kubernetes Compute, development mode on, no Sandbox Driver, and an admitted Installation provider, when the deployer deploys dedicated `pi`, then the deploy API persists an Agent revision in PostgreSQL before either workload starts, that revision stores id `pi` and mode `dedicated`, the gateway and the Pi workload become ready, and one turn returns a model reply through the gateway. Verify with an integration test that calls the real deploy path and reads the stored revision before readiness. A mock of the listener does not satisfy this criterion. A live provider credential is a prerequisite. Until that credential is present, report AC-1 unverified for the model reply and still require the stored revision, the workload, and the refusal proof.
- **AC-2 — Refusal:** Given the same Installation, when the deployer selects embedded `pi`, a Sandbox Driver for `pi`, an unsupported runtime id, or a runtime selection that conflicts with the execution mode, then admission refuses the deployment and no Pi Pod starts. A valid dedicated Codex deployment and a valid OpenClaw deployment still succeed. Verify in the same integration suite.
- **AC-3 — Credential:** Given direct delivery of a static model Source, when the Pi workload starts, then that Source is present on the Pi workload and the model binding does not place it on the gateway. Development mode is on. Verify from the Pod environment and the gateway Pod environment in the integration test, without printing the secret.
- **AC-4 — Listener down:** Given a Pi workload whose listener is not serving, when Compute checks readiness, then the revision does not become ready and the Agent stays unavailable. Verify by observing the deployment status.
- **AC-5 — Listener authorization:** Given a ready dedicated Pi revision, when the caller is missing or is not the gateway bound to that Agent revision, then the listener rejects the turn before Pi runs it. Verify with a denial case in the Kubernetes integration. The plan names the wire check.

## Delivery and verification

1. Submit this RFC. This change contains the proposal only.
2. Write `specs/plans/20261218-dedicated-pi-harness.md` after review starts. The plan names the Pi settings keys, the listener protocol, the image digest, and the test file. Product code waits until this RFC is in a pull request, then proceeds in parallel with review.
3. Implementation extends the Kubernetes Agent deploy test, adds the credential-deployment constraint for dedicated Pi startup, updates the harness reference, and adds or updates the flow doc. The Kubernetes integration includes the listener denial case. Map the results to AC-1 through AC-5.

Nothing in this RFC has been executed. AC-1 through AC-4 are unverified.

<a id="alternatives-and-open-decisions"></a>

## Rationale and alternatives

Dedicated `pi` matches the existing split for dedicated Codex: OCC admits the pair, Compute starts a separate workload, and the gateway remains the front door. The new piece is the listener, because Pi's current adapter is stdio.

Keeping today's resolver leaves Pi undeployable. That preserves the closed set and does not meet a request for a Pi Harness.

Spawning Pi inside OpenClaw reuses `acpx` and avoids the listener. It does not store a `pi` Harness id, and it does not apply the Installation provider.

## Unresolved questions

- Maintainers decide whether a third Harness id belongs in this milestone. This document stays `Proposed` until that decision is recorded. Drafting it does not accept it.
- The implementation plan chooses the listener bridge, `pi-acp` stdio or `pi --mode rpc`, from the adapter's current behavior, names the wire check that rejects a missing or mismatched gateway, and names the Pi settings that receive `protocol`, `baseUrl`, and the credential.
- The plan pins the Pi runtime image by digest. This RFC does not select the image.

<a id="amendment-implementation-decisions"></a>

## Amendment: implementation decisions (2026-12-21)

The implementation in [#8937](https://github.com/openclaw/openclaw-enterprise/pull/8937)
answers the open questions above. The maintainer decision on the milestone stays open.

- **Listener bridge:** The gateway keeps the session and uses the acpx plugin's `pi`
  agent. acpx starts only a local stdio agent, so its `pi` command is a relay that
  carries ACP over a WebSocket to a listener in the Pi workload. The listener starts
  `pi-acp` for each connection. Pi has no ACP or network mode.
- **Wire check:** The relay presents the per-Agent transport token that Dedicated
  Codex uses, as `Authorization: Bearer`. The listener compares the token's SHA-256
  in constant time and refuses a missing or wrong token with `401` before it starts
  `pi-acp`. The existing per-Agent Service selectors and NetworkPolicies admit only
  this Agent's gateway.
- **Pi settings:** At each start the listener writes `models.json` with provider
  `compatible`, the admitted `baseUrl`, the `api` protocol, `apiKey` `$OPENAI_API_KEY`
  and the admitted model IDs. `settings.json` sets the default model, `sessionDir` and
  `defaultProjectTrust` `never`.
- **Image:** The runtime image's `pi-harness` stage installs Pi, `pi-acp` and acpx from
  a frozen lockfile without lifecycle scripts. Only Dedicated Pi gateways load acpx.
  The Installation's digest-pinned runtime image carries them.
- **Persistence:** Migration `0163_dedicated_pi_startup` admits the Pi startup snapshot.
- **Further refusals:** Admission also refuses `executionCluster` and an authored
  `plugins.entries.acpx`.
- **Console:** This replaces the Console non-goal. Create Agent offers Pi only where the
  Installation can run it: direct model delivery, no Sandbox Driver, and the built-in
  OpenAI provider with an API key Source.

## References

- [Harness execution topology](../../docs/reference/harness-execution.md#supported-topology)
- [Development mode](../../docs/reference/agents/deployment.md#development-mode)
- [Model providers](../../docs/reference/drivers/kubernetes-compute/model-provider.md)
- [`openClawProgram`](../../apps/controller/src/drivers/compute/openclaw-program.ts)
- [acpx Pi profile](https://github.com/openclaw/acpx/blob/main/agents/Pi.md)
- [pi-acp](https://www.npmjs.com/package/pi-acp)
