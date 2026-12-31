---
status: Proposed
implementation_status: Implemented
author: kevinlin-openai
---

# OpenClaw Gateway extensions and Harness file delivery

- **ID** RFC-20261217-gateway-extensions
- **Created** 2026-12-17
- **Related** [Platform Drivers](20261202-platform-driver.md#future-work)

## Summary

An Installation operator supplies an inline JavaScript module in a Platform
Driver manifest. OCE computes the module's digest, pins it to the Agent
revision, and loads the module as a plugin in the selected Agent's Gateway.

The [reference extension](#write-a-file-through-the-paired-node) calls
OpenClaw File Transfer directly. It publishes binary data to a dedicated
Harness using the same plugin API available to other Gateway extensions.

## Motivation

[Platform Drivers](../../docs/reference/drivers/platform.md) can mount sidecar
output in a Gateway. The Harness has separate storage. A trusted Gateway
extension can read that output and send it over the existing
[workspace node connection](../../docs/flows/workspace-files.md#execution-trace).
This supports binary files, including application data that changes after
deployment. [Namespace Plugin imports](../../docs/reference/namespace-plugin-releases.md#package-contents)
exclude executable extensions.

## Goals

- Install a trusted Gateway plugin without rebuilding the image for each customer.
- Pin the module's code for each Agent revision.
- Demonstrate file delivery on native Kubernetes and OpenShell with the
  existing workspace connection, authorization, and retention rules.

## Non-goals

Agent authors cannot supply executable code. The proposal excludes general
file synchronization, Harness Pod patches, remote MCP server integration,
and application-specific credential handling.

## Proposal

### Install an extension

Version 1 accepts only `id` and `inline` in each `gateway.extensions` entry.
Mount the same operator-owned [Platform manifest](../../docs/reference/drivers/platform.md#configuration)
read-only on the API and Worker. An authorized deployer selects the registration with
`platformDrivers: [example-transfer]` on the Agent.

Anyone who can change this manifest can run code with the Gateway
process's authority on the next deployment. Restrict write access to the
manifest and any backing ConfigMap to trusted Installation operators.
Review the inline module as privileged code.

Register the manifest in the Installation. The test extension creates its
own input file. It needs no data mount or additional policy.

```yaml
drivers:
  platform:
    - id: example-transfer
      manifestPath: /etc/oce/platform/example-transfer.yaml
```

### Pin and load the module

1. The API and Worker each validate `PlatformManifestSource` at startup.
   They compute SHA-256 over the exact UTF-8 bytes of each decoded `inline`
   string, including any final newline. The controller never runs the code.
2. Admission freezes the extension ID and digest in the Agent revision.
   Before stopping a predecessor, check deployment authority, plugin and
   mount conflicts, explicit denies, disabled entries, and module integrity.
   Reserve bundled plugin IDs and aliases even without an explicit entry.
   Reject custom `plugins.load.paths` when extensions are selected. A
   directory name does not identify the plugins it contains. OCE knows
   the IDs of its own audit, MCP policy and staged extension paths.
   Require [managed mode](../../docs/reference/agents/gateway-managed-mode.md)
   to prevent native edits to the binding. The registry probe needs the
   generated `gateway.auth.password` environment reference.
   The API and Worker each check the [complete Gateway snapshot](../../docs/reference/drivers/compute-admission.md#gateway-configmap-size)
   before replacement. Count the rendered configuration, tracing settings,
   CA certificates and each distinct module's UTF-8 bytes.
3. Compute stores the verified source alongside `openclaw.json` in the
   existing immutable Gateway ConfigMap for this revision. The Gateway's
   existing init container verifies the bytes and creates a private plugin
   directory. The Gateway mounts it read-only. No separate extension
   ConfigMap is needed.
4. Check the expected plugin ID in the running Gateway's
   [current registry](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/gateway/server-methods/plugins.ts#L120-L167).
   Require `active` with no reported service failure. A plugin may register
   hooks or tools without a service. File delivery is independent of readiness.
5. Reload the manifest and deploy a new revision to change the code.
   Repair uses the existing revision's verified copy. Rebuild a missing
   copy only from matching bytes. Failed preflight leaves the serving
   revision intact. If startup fails after handoff, clean up the candidate.
   Recovery may require a new deployment.

### Write a file through the paired node

Save this test manifest as `example-transfer.yaml`. The extension creates
a temporary binary file, reads it, and sends it to the Harness. Only the
test creates and removes the source. In production, read the file that the
sidecar publishes to a [shared volume](../../docs/reference/drivers/platform.md#processes-and-access).

```yaml
version: 1
gateway:
  extensions:
    - id: sample-file
      inline: |
        import { createHash, randomUUID } from "node:crypto"
        import { readFile, rm, writeFile } from "node:fs/promises"
        import { tmpdir } from "node:os"
        import { join } from "node:path"

        export default function register(api) {
          if (api.registrationMode !== "full") return
          const source = join(tmpdir(), "sample-file-" + randomUUID() + ".bin")
          const destination = "media/inbound/openclaw-staged-example/payload.bin"
          function workspace() {
            const { plugins } = api.runtime.config.current()
            return plugins?.entries?.["file-transfer"]?.config?.workspaces?.main
          }

          api.registerService({
            id: api.id,
            apiVersion: 2,
            async start({ scheduler }) {
              // Test input only. A production sidecar owns its output file.
              await writeFile(source, Buffer.from([0, 1, 2, 255]), { flag: "wx", mode: 0o600 })
              let acknowledged
              async function publish() {
                try {
                  const { nodeId, remoteRoot } = workspace() ?? {}
                  if (!nodeId || !remoteRoot) {
                    acknowledged = undefined
                    return
                  }

                  const { nodes } = await api.runtime.nodes.list({ connected: true })
                  const node = nodes.find(entry => entry.nodeId === nodeId)
                  if (!node) {
                    acknowledged = undefined
                    return
                  }

                  const signal = AbortSignal.any([
                    scheduler.signal, AbortSignal.timeout(10000)
                  ])
                  const bytes = await readFile(source, { signal })
                  const current = workspace()
                  if (current?.nodeId !== nodeId || current.remoteRoot !== remoteRoot) {
                    acknowledged = undefined
                    return
                  }
                  const sha256 = createHash("sha256").update(bytes).digest("hex")
                  const path = join(remoteRoot, destination)
                  const key = JSON.stringify([nodeId, node.connectedAtMs, path, sha256])
                  if (key === acknowledged) return

                  acknowledged = undefined
                  signal.throwIfAborted()
                  const result = await api.runtime.nodes.invoke({
                    nodeId,
                    command: "file.write",
                    params: {
                      path,
                      contentBase64: bytes.toString("base64"),
                      expectedSha256: sha256,
                      overwrite: true,
                      createParents: true,
                      followSymlinks: false,
                      rejectHardlinks: true
                    },
                    timeoutMs: 10000,
                    signal
                  })
                  const receipt = result?.payload
                  if (!result?.ok || !receipt?.ok || receipt.sha256 !== sha256 ||
                      receipt.size !== bytes.length || receipt.path !== path) {
                    throw new Error("Unconfirmed write")
                  }
                  if (node.connectedAtMs != null && !signal.aborted) acknowledged = key
                } catch {
                  if (!scheduler.signal.aborted) api.logger.warn("Will retry file transfer")
                }
              }

              scheduler.schedule({
                id: "publish",
                delayMs: 0,
                everyMs: 5000,
                run: publish
              })
            },
            async stop() {
              await rm(source, { force: true })
            }
          })
        }
```

For Agents with extensions, the launcher exposes `workspaces.main` only
when OCE has bound the node to this revision. Before enrollment, withhold
preconfigured or stale `main` in the effective configuration. Use the
[revision binding](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts#L3439-L3466)
or the controller-supplied node ID. Invalidate a lost or replaced binding.
The extension waits for that exact node to connect and checks the binding
again after reading the file.

File Transfer enforces the allowed paths. The example uses the default
inbound write rule. On success, the Harness file contains `00 01 02 ff`.

```mermaid
flowchart TB
  subgraph Gateway["Agent Gateway Pod"]
    B["Inline test extension"] -->|writeFile| A["Temporary binary file"]
    A -->|readFile| B
    B -->|api.runtime.nodes.invoke| C["OpenClaw Gateway"]
    C -->|file.write| D["File Transfer policy"]
  end
  subgraph Harness["Dedicated Harness"]
    E["Paired node"] -->|writes| F["Workspace file"]
  end
  D -->|existing node connection| E
```

[OpenClaw dispatches the call in process](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/gateway/server-plugins.ts#L237-L285).
Its [background plugin client](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/gateway/server-plugins.test.ts#L821-L877)
uses `operator.write`. Calls made for an authenticated request retain the
caller's authority. Pairing, command permissions, and
[File Transfer checks](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/extensions/file-transfer/src/shared/node-invoke-policy.ts#L267-L351)
still apply. The service method `ctx.invokeNode` is reserved for
[commands the plugin owns](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/plugins/sdk-runtime/gateway-and-nodes.md#L550-L557).

The [service scheduler](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/plugins/sdk-runtime/gateway-and-nodes.md#L13-L59)
runs the first poll at startup and waits five seconds after each poll
finishes. The extension skips identical bytes after the node confirms the
path, size, and digest. A failed or unconfirmed write clears that record. The
next poll reads the current bytes. A disconnect or a change in
`connectedAtMs` causes a fresh write on the next connected poll. If the
node omits its connection time, the example sends the bytes on each poll.

The scheduler cancels future polls on unload. Stop and replacement use
the existing workload teardown. A dispatched write can finish or be
interrupted, and the reply can be lost. File Transfer
[can overwrite a file in place](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/extensions/file-transfer/src/node-host/file-write.ts#L209-L245).
The application coordinates with readers and owns expiry and deletion.
Workspace retention applies after Stop or detach.

For a Kerberos use case, the sidecar retains its broker token and keytab.
The customer decides which tickets to export and configures its local
client to use the resulting file. Processes with workspace read access can
copy the file. Removing a copy from the workspace cannot recall copies
already made.

## Interface changes

### APIs

No changes to HTTP or CLI inputs. Modules export the standard
[`register(api)` function](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/module-export.ts#L15-L37).

### IAM

No changes. Existing deployment admission, node pairing, and File Transfer
authorization apply to the selected Agent and destination.

### Database entities

The `AgentRevision.platform` database snapshot records extension
IDs and digests. Keep source and payload bytes out of the database and
logs. Keep credentials out of the manifest.

Both deployment paths audit the registration IDs, plugin IDs and digests.
For large selections, [linked audit events](../../docs/reference/drivers/platform.md#lifecycle)
carry ordered batches. The deployment event retains the authorization
evidence. Replaying a guarded deployment does not record it twice.

### Driver contracts

Use separate schemas for the operator's YAML and the normalized manifest.
`ExistingPlatformManifest` denotes the
[current Platform manifest type](../../packages/contracts/src/drivers/platform/index.ts#L52-L111).
Both shapes keep its other fields and the existing Gateway container fields.
Installation policy stays unchanged.

```ts
interface GatewayExtension {
  readonly id: string;
  readonly inline: string;
}

interface GatewayExtensionDescriptor {
  readonly id: string;
  readonly sha256: string;
}

type PlatformManifestSource = Omit<ExistingPlatformManifest, "gateway"> & {
  readonly gateway?: NonNullable<ExistingPlatformManifest["gateway"]> & {
    readonly extensions?: readonly GatewayExtension[];
  };
};

type PlatformManifest = Omit<ExistingPlatformManifest, "gateway"> & {
  readonly gateway?: NonNullable<ExistingPlatformManifest["gateway"]> & {
    readonly extensions?: readonly GatewayExtensionDescriptor[];
  };
};
```

The loader replaces each `inline` string with its computed `sha256` in
`PlatformBinding.manifest`. Only the internal descriptor has this field.
[OCC admission](../../packages/occ/src/agent-deployment-admission.ts#L1668-L1682)
passes the normalized manifest to `Compute.admitPlatform` and freezes
it in `PlatformSnapshot.manifest`.

[Installation composition](../../apps/controller/src/composition/installation-config.ts#L2023-L2026)
injects this read-only lookup into Kubernetes Compute in each process.
It returns the exact decoded source for a matching registration, ID, and
digest, or `undefined`. This is an internal dependency.

```ts
type LookupGatewayExtension = (
  registrationId: string,
  extensionId: string,
  sha256: string,
) => string | undefined;
```

`prepareRevision(context: PlatformRevisionContext): GatewayContribution`
keeps its signature. It validates the frozen manifest and returns it with
the registration ID. The Sandbox Driver still provisions the Harness.

## Simplifications

The existing Gateway snapshot, init container, and registry probe handle
installation. The example owns the destination, publication, retries, and
duplicate suppression.

## Acceptance Criteria

- **AC-1** Load a plugin with no service. Verify the expected ID is active
  in the current registry. Separately, verify a reported service failure
  prevents readiness. Compare the pinned digest with the staged module.
  The Harness and unselected Agents load no extension code.
- **AC-2** Reject file references, extra fields, duplicate IDs, conflicting
  plugins, oversized snapshots, and missing or mismatched source for new
  deployments before stopping the serving revision. Verify command and
  path denials. With a stale `main` and an unrelated connected node, verify
  zero writes until OCE binds this revision, then write only to its node.
- **AC-3** Run the test extension on native Kubernetes and OpenShell. Verify
  initial and updated bytes without redeployment. Verify the extension
  skips acknowledged duplicates and retries after a lost reply. Omit
  `development` on an eligible OpenShell deployment.
- **AC-4** Reconnect the same node and verify one fresh write. Verify repair
  after a source change and cleanup after a failed launch. After Stop,
  replacement, or detach, verify the retired service starts no new writes.
  Preserve the successor's files and existing workspace retention rules.

## Delivery and verification

See the [operator reference](../../docs/reference/drivers/platform.md#install-a-gateway-extension),
[Gateway staging code](../../apps/controller/src/drivers/compute/kubernetes/gateway-extensions.ts)
and [verification record](../plans/20261217-gateway-extensions.md#verification-record).
Native Kubernetes and managed OpenShell delivered and updated the example
file on the enrolled node. Both passed reconnect, failed startup and
retirement during a write. Qualify Kerberos separately with the intended
broker, KDC and client.

## Rationale and alternatives

A custom Gateway image works for fixed plugins but requires a rebuild for
each release. The stock file-transfer path supports ordinary workspace files.
An application that needs private credentials outside that workspace needs a
different delivery design.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-21 14:39 PST — Clarify plugin conflicts, Worker sizing, audit batches and dedicated Harness verification. (347b4bbbc)

- 2026-12-21 12:32 PST — Record the implementation and the admission checks for registry access, plugin IDs and workspace binding. (26d5b638d)

- 2026-12-21 11:56 PST — Reuse the Gateway snapshot, bind delivery to the current revision, and generate test data in the extension. (644491437)

- 2026-12-21 11:38 PST — Trust the operator's inline module, compute its digest in OCE, and set the example destination in code. (3834be6d6)

- 2026-12-21 10:58 PST — Limit extension source to inline modules and demonstrate direct File Transfer with the plugin SDK. (260be6985)

- 2026-12-21 10:37 PST — Specify acknowledged write deduplication, reconnect publication, and existing Stop behavior. (41357bc8b)

- 2026-12-21 10:30 PST — Define the source and normalized Platform manifest types and the admission boundary. (b8e91a8c9)

- 2026-12-21 10:29 PST — Define extension capability requests and Gateway adapter authority. (28e13dc88)

- 2026-12-21 09:47 PST — Reuse Harness node file transfer for generic writes under existing admission rules. (4d2abd2f9)

- 2026-12-17 17:22 PST — Propose operator-installed Gateway extensions and a private Harness receiver. (4d2abd2f9)
