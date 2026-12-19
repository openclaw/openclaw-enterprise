---
created: 2026-12-18
updated: 2026-12-18
---

# Dedicated Pi Harness Flow

## Overview

This flow follows one Dedicated Pi turn from admission to the model call. The
[Dedicated Pi reference](../reference/dedicated-pi-harness.md) owns the supported
behavior and limits. Dedicated Pi reuses the Dedicated Codex workload shape in the
[Harness execution topology flow](harness-execution-topology.md). Only the gateway
plugin and the Harness program are different.

```mermaid
flowchart LR
  Caller["<b>Caller</b><br/>POST /agents/{id}/chat"]
  Gateway["<b>Gateway Pod</b><br/>acpx plugin and relay"]
  Listener["<b>Harness Pod</b><br/>Pi listener"]
  Node["<b>Harness Pod</b><br/>workspace node"]
  Pi["<b>Harness Pod</b><br/>pi-acp and Pi"]
  Model["<b>Model provider</b>"]
  Caller --> Gateway
  Gateway -->|"WebSocket and token"| Listener
  Listener -->|"stdio"| Pi
  Pi -->|"HTTPS and model key"| Model
  Gateway <-->|"file tools"| Node
```

## Admission

1. [`resolveConfiguredHarness`](../../packages/occ/src/configured-harness.ts) reads
   `agentRuntime.id` `pi`. It refuses `pi` for a model outside the `openai` provider.
2. [`openClawProgram`](../../apps/controller/src/drivers/compute/openclaw-program.ts)
   maps dedicated `pi` to the `pi-acp` program, and
   [`resolveApprovedHarness`](../../apps/controller/src/composition/production-harness.ts)
   approves `pi@1.0.0`. Embedded `pi` has no program, so admission refuses it.
3. [`requirePiWithoutSandbox`](../../packages/occ/src/agent-harness-topology.ts)
   refuses a selected Sandbox Driver at deployment and in stored provisioning work.
4. `credentialSourceHarnessAuthSnapshot` in
   [`harness-auth.ts`](../../packages/occ/src/harness-auth.ts) admits only direct
   delivery of a static API key Source. The revision stores it as a startup snapshot.
   Migration `0161_dedicated_pi_startup` admits that snapshot in
   `agent_revisions_credential_deployment`.
5. Kubernetes Compute `validateAdmittedHarnessAuth` refuses `plugins.entries.acpx`
   and `executionCluster`, and accepts only `openai/` models for the topology.

## Workloads

The worker prepares the revision with the Dedicated Codex steps in
[`index.ts`](../../apps/controller/src/drivers/compute/kubernetes/index.ts). The
`agent-<agent>` Service selects the candidate Harness before the first gateway
starts. The NetworkPolicies, the transport Secret and the workspace node enrollment
are the same.

- `dedicatedProgram` builds the `pi-acp` program from the Installation provider in
  the revision's Harness settings and the admitted `openai/` selections.
- `harnessLaunch` sets `APP_SERVER_PORT`, `APP_SERVER_TOKEN` from the revision's
  Harness Secret, `OPENAI_API_KEY` from the staged Source, and `PI_*` settings.
  The Harness uses `images.agent`.
- The Harness retains the workspace and `pi-sessions` on the workspace volume. Pi's
  agent directory stays in the Pod.
- `harnessCommand` in
  [`program.ts`](../../apps/controller/src/drivers/compute/kubernetes/harness/program.ts)
  runs `tini`, the workspace setup check and the workspace node supervisor. Its
  second child is the Pi listener from `piLaunchEntrypoint` in
  [`runtime-entrypoints.ts`](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts).

## Gateway configuration

`piGatewayConfiguration` in `index.ts` renders the gateway document:

- It maps `openai/<model>` to `acp-pi/compatible/<model>` and runtime `pi` to `acp-pi`.
- It adds the acpx plugin path from `/opt/oce/pi-harness` to `plugins.load.paths`.
- It sets the acpx `pi` agent command to the
  [relay](../../deploy/runtime/pi-harness/relay.mjs). The relay inherits only
  `APP_SERVER_URL` and `APP_SERVER_TOKEN`. It disables the Pi session catalog.
- It removes the `openai` provider key. The gateway entrypoint also pins the
  provider rows to a closed endpoint because `APP_SERVER_URL` is set.

## Turn

1. The gateway selects the `acp-pi` harness. acpx starts the relay as its local
   ACP agent process and sends ACP over stdio.
2. The relay opens `ws://agent-<agent>.<namespace>.svc:18790` with
   `Authorization: Bearer <token>`. It sends pings and exits when the listener
   stops answering, so acpx starts a new relay for the next request.
3. The listener compares the SHA-256 of the token in constant time. It refuses a
   missing or wrong token with `401` before it starts a process.
4. For each connection, the listener starts `pi-acp` in `/home/node/workspace`.
   `pi-acp` starts `pi --mode rpc`. Pi reads `models.json`, which names
   `$OPENAI_API_KEY`, and calls the provider.
5. Pi runs its tools in the Harness Pod. The gateway's file tools reach the same
   files through the workspace node.

## Packaging

The `pi-harness` stage in [`deploy/runtime/Dockerfile`](../../deploy/runtime/Dockerfile)
installs [`deploy/runtime/pi-harness`](../../deploy/runtime/pi-harness/package.json)
with its frozen lockfile and without lifecycle scripts. It skips the native Claude
and Codex binaries that acpx's other adapters need. The runtime stage checks each
installed version against `package.json`.

## Verification

The Dedicated Pi case in
[`harness-topology-k3d-real.test.mjs`](../../tests/integration/harness-topology-k3d-real.test.mjs)
proves the deployment, key placement, process supervisor, token refusal and a real
model turn. [`kubernetes-compute.test.mjs`](../../tests/conformance/kubernetes-compute.test.mjs)
covers the Compute admission refusals.
