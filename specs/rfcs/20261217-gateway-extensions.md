---
status: Proposed
implementation_status: Not implemented
author: kevinlin-openai
---

# OpenClaw Gateway extensions and Harness file delivery

- **ID** RFC-20261217-gateway-extensions
- **Created** 2026-12-17
- **Related** [Platform Drivers](20261202-platform-driver.md#future-work)

## Summary

An Installation operator supplies an inline JavaScript module in a Platform
Driver manifest. OCE verifies its SHA-256 digest and loads the module as a
plugin in the selected Agent's Gateway. The operator supplies optional
plugin configuration in Installation policy.

The [reference extension](#write-a-file-through-the-paired-node) calls
OpenClaw File Transfer directly. It publishes binary data to a dedicated
Harness using the same plugin API available to other Gateway extensions.

## Motivation

[Platform Drivers](../../docs/reference/drivers/platform.md) can mount sidecar
output in a Gateway. The Harness has separate storage. An approved Gateway
extension can read that output and send it over the existing
[workspace node connection](../../docs/flows/workspace-files.md#execution-trace).
This supports binary files, including application data that changes after
deployment. [Namespace Plugin imports](../../docs/reference/namespace-plugin-releases.md#package-contents)
exclude executable extensions.

## Goals

- Install a trusted Gateway plugin without rebuilding the image for each customer.
- Pin its code and configuration for each Agent revision.
- Demonstrate file delivery on native Kubernetes and OpenShell with the
  existing workspace connection, authorization, and retention rules.

## Non-goals

Agent authors cannot supply executable code. The proposal excludes general
file synchronization, Harness Pod patches, remote MCP server integration,
and application-specific credential handling.

## Proposal

### Install an extension

Version 1 accepts only inline modules. Put `id` and `inline` in each
`gateway.extensions` entry. Mount the [Platform manifest](../../docs/reference/drivers/platform.md#configuration)
on the API and Worker. Only Installation operators can supply code and
configuration. An authorized deployer selects the registration with
`platformDrivers: [example-transfer]` on the Agent.

For the example, create an immutable `sample-export` ConfigMap in the
Gateway namespace. Set the `payload.bin` key in `binaryData` to `AAEC/w==`.
This supplies four sample bytes. Add the following to the Installation.

```yaml
drivers:
  platform:
    - id: example-transfer
      manifestPath: /etc/oce/platform/example-transfer.yaml
platformPolicy:
  configMaps: [sample-export]
  gatewayExtensions:
    - registrationId: example-transfer
      id: sample-file
      sha256: 56e5caf3fde4ed6f1e599a41e7b51a15c7bf60591847119b8b4914a54fdf613f
      config:
        destination: media/inbound/openclaw-staged-example/payload.bin
```

The approval pins the exact UTF-8 bytes of the decoded `inline` string,
including its final newline. OCE passes the approved `config` to the
plugin as `api.pluginConfig`. Here, `destination` is a setting the example
reads. OpenClaw's File Transfer policy determines which paths the plugin
can write. Review the module as privileged code. It runs with the Gateway
process's authority and can use other available plugin APIs.

### Load the approved bytes

1. The API and Worker validate `PlatformManifestSource` at startup.
   Each entry supplies one self-contained UTF-8 ES module. Keep its
   bytes in the local registration by digest. The controller never
   evaluates the source or installs dependencies.
2. Match the registration ID, extension ID, and digest to one approval.
   Validate the resulting `PlatformManifest` before admission copies it
   into the revision. Freeze each extension's ID, digest, and approved
   configuration. Before stopping a predecessor, check the approval,
   deployment authority, plugin IDs and mount paths. Refuse conflicts
   with existing plugins, explicit denies, or disabled plugins.
3. Compute stages the verified module and generated plugin manifest in a
   revision-owned immutable ConfigMap. Mount it read-only on the Gateway.
   Configure the exact plugin directory, ID, and settings. Preserve
   existing plugin permissions. Verify that the running registry loaded
   the expected module and that its service started.
4. Changes to code require a new digest approval. Reload and deploy to use
   new code or settings. Repair uses the pinned copy and frozen settings.
   Rebuild a lost copy only from matching bytes. A failed preflight leaves
   the serving revision intact. If startup fails after handoff, clean up
   the candidate. Recovery may require a new deployment.

### Write a file through the paired node

Save this complete manifest as `example-transfer.yaml`. The extension
reads the mounted payload and writes it relative to the Harness workspace.
For changing data, a sidecar can publish `payload.bin` to a shared
[memory volume](../../docs/reference/drivers/platform.md#processes-and-access)
at the same Gateway mount path.

```yaml
version: 1
volumes:
  - name: export
    configMap: { name: sample-export }
gateway:
  volumeMounts:
    - { name: export, mountPath: /run/platform/export, readOnly: true }
  extensions:
    - id: sample-file
      inline: |
        import { createHash } from "node:crypto"
        import { readFile } from "node:fs/promises"
        import { join } from "node:path"

        export default function register(api) {
          if (api.registrationMode !== "full") return
          const destination = api.pluginConfig?.destination
          const validPart = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/
          if (typeof destination !== "string" ||
              !destination.split("/").every(part => validPart.test(part))) {
            throw new Error("Expected a workspace-relative destination")
          }

          api.registerService({
            id: api.id,
            apiVersion: 2,
            start({ scheduler }) {
              let acknowledged
              async function publish() {
                try {
                  const { plugins } = api.runtime.config.current()
                  const transfer = plugins?.entries?.["file-transfer"]?.config
                  const workspace = transfer?.workspaces?.main
                  if (!workspace?.nodeId || !workspace.remoteRoot) {
                    acknowledged = undefined
                    return
                  }

                  const { nodeId, remoteRoot } = workspace
                  const { nodes } = await api.runtime.nodes.list({ connected: true })
                  const node = nodes.find(entry => entry.nodeId === nodeId)
                  if (!node) {
                    acknowledged = undefined
                    return
                  }

                  const signal = AbortSignal.any([
                    scheduler.signal, AbortSignal.timeout(10000)
                  ])
                  const bytes = await readFile("/run/platform/export/payload.bin", { signal })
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
            }
          })
        }
```

The extension reads the [workspace binding](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts#L3175-L3224)
that OCE sets for `main`. The example destination matches OCE's default
inbound write rule. On a successful transfer, the Harness file contains
the bytes `00 01 02 ff`.

```mermaid
flowchart TB
  subgraph Gateway["Agent Gateway Pod"]
    A["Mounted payload"] -->|readFile| B["Inline extension"]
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
finishes. Delivery is independent of Gateway and Harness readiness.
The extension skips identical bytes after the node confirms the path,
size, and digest. A failed or unconfirmed write clears that record. The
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

The existing `AgentRevision.platform` JSON snapshot gains extension IDs,
digests, and approved configuration. Keep credentials out of configuration.
Keep module source and transferred bytes out of the snapshot and logs.

### Driver contracts

Use separate schemas for the operator's YAML and the normalized manifest.
`ExistingPlatformManifest` denotes the
[current Platform manifest type](../../packages/contracts/src/drivers/platform/index.ts#L52-L91).
Both shapes keep its other fields and the existing Gateway container fields.
Extend [Installation policy](../../apps/controller/src/drivers/platform/gateway-policy.ts)
with `gatewayExtensions?: readonly GatewayExtensionApproval[]`.

```ts
interface GatewayExtensionSource {
  readonly id: string;
  readonly inline: string;
}

type JsonValue =
  string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

interface GatewayExtensionDescriptor {
  readonly id: string;
  readonly sha256: string;
  readonly config?: { readonly [key: string]: JsonValue };
}

interface GatewayExtensionApproval extends GatewayExtensionDescriptor {
  readonly registrationId: string;
}

type PlatformManifestSource = Omit<ExistingPlatformManifest, "gateway"> & {
  readonly gateway?: NonNullable<ExistingPlatformManifest["gateway"]> & {
    readonly extensions?: readonly GatewayExtensionSource[];
  };
};

type PlatformManifest = Omit<ExistingPlatformManifest, "gateway"> & {
  readonly gateway?: NonNullable<ExistingPlatformManifest["gateway"]> & {
    readonly extensions?: readonly GatewayExtensionDescriptor[];
  };
};
```

`PlatformBinding.manifest` exposes the normalized shape.
[OCC admission](../../packages/occ/src/agent-deployment-admission.ts#L1620-L1672)
checks the selected binding against Installation policy before copying it
into the input for `Compute.admitPlatform`. Admission freezes that shape
in `PlatformSnapshot.manifest`. Only the operator's approval can supply
`config`. Each extension validates its own settings.

`prepareRevision(context: PlatformRevisionContext): GatewayContribution`
keeps its signature. It validates the frozen manifest against the
normalized schema and returns that shape in `GatewayContribution.manifest`.
The registration ID remains on `GatewayContribution`. Compute loads the
module by the approved digest. The Sandbox Driver continues to provision
its existing Harness.

## Simplifications

OCE supplies the approved module and its settings. The extension uses the
existing OpenClaw scheduler and node API. File delivery, retries, and
duplicate suppression belong to the example. A Gateway-only plugin can use
the same installation flow with no File Transfer configuration.

## Acceptance Criteria

- **AC-1** Deploy an inline service. Verify its digest and configuration
  in the snapshot and on the running Gateway. Verify the Harness and an
  unselected Agent load no customer code.
- **AC-2** Refuse file references, duplicate IDs, missing approvals, digest
  mismatches, and plugin conflicts before stopping the serving revision.
  Verify the sample rejects malformed destinations, the Gateway blocks
  denied commands, and File Transfer blocks disallowed paths.
- **AC-3** Run the example on native Kubernetes and OpenShell. Verify
  direct `file.write` delivery and updated bytes without redeployment.
  Verify the extension skips acknowledged duplicates and retries an
  unconfirmed write. Include an otherwise eligible OpenShell deployment
  with `development` omitted.
- **AC-4** Reconnect the same node with unchanged bytes. Verify one fresh
  write on the new connection and no writes to another node. Verify the
  retired service starts no new writes after Stop, replacement, or detach.
  Check workspace retention.

## Delivery and verification

The [implementation plan](../plans/20261217-gateway-extensions.md) covers
inline loading and verification of the reference extension. Qualify
Kerberos separately with the intended broker, KDC, and client.

## Rationale and alternatives

A custom Gateway image works for fixed plugins but requires a rebuild for
each release. The stock file-transfer path supports ordinary workspace files.
An application that needs private credentials outside that workspace needs a
different delivery design.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-21 10:58 PST — Limit extension source to inline modules and demonstrate direct File Transfer with the plugin SDK. (260be6985)

- 2026-12-21 10:37 PST — Specify acknowledged write deduplication, reconnect publication, and existing Stop behavior. (41357bc8b)

- 2026-12-21 10:30 PST — Define the source and normalized Platform manifest types and the admission boundary. (b8e91a8c9)

- 2026-12-21 10:29 PST — Define extension capability requests and Gateway adapter authority. (28e13dc88)

- 2026-12-21 09:47 PST — Reuse Harness node file transfer for generic writes under existing admission rules. (4d2abd2f9)

- 2026-12-17 17:22 PST — Propose operator-installed Gateway extensions and a private Harness receiver. (4d2abd2f9)
