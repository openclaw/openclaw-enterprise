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

Let an Installation operator add a JavaScript module to a Platform Driver's
`gateway.extensions` list. Supply the module inline or as a local file. OCE
loads it as an OpenClaw plugin in the selected Agent's Gateway. An
extension can request `harnessFile.write` to write one file through the
existing paired Harness node and File Transfer plugin. Installation policy
approves the capability and specifies the destination.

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
- Write and update an operator-approved file over the existing workspace
  connection on native Kubernetes and OpenShell.
- Preserve the existing file authorization and workspace retention rules.

## Non-goals

Agent authors cannot supply executable code. The proposal excludes general
file synchronization, Harness Pod patches, remote MCP server integration,
and application-specific credential handling.

## Proposal

### Install an extension

Add the module under `gateway.extensions` alongside any data mounts. For
the file form, mount `sample-file.mjs` beside the manifest on the API and
Worker. The existing [Helm ConfigMap](../../docs/reference/drivers/platform.md#configuration)
can carry both files. The Agent selects `platformDrivers: [example-transfer]`.

```yaml
gateway:
  extensions:
    - id: sample-file
      requires: [harnessFile.write]
      file: sample-file.mjs
```

Alternatively, put the same module in `inline`. This example reads a binary
file supplied by a sidecar. To use the file form, save the decoded `inline`
value as `sample-file.mjs`.

```yaml
gateway:
  extensions:
    - id: sample-file
      requires: [harnessFile.write]
      inline: |
        import { readFile } from "node:fs/promises"

        export default function register(api, { provideFile }) {
          if (api.registrationMode !== "full") return
          provideFile(() => readFile("/run/platform/export/payload.bin"))
        }
```

The manifest's `requires` list declares which platform capabilities the
module needs. Version 1 accepts `harnessFile.write`, a request to write one
file in the Agent's Harness workspace. A Gateway-only extension omits
`requires` or sets it to `[]` and uses `register(api)`.

Installation policy pins the decoded UTF-8 module bytes, including one
final newline. Only `harnessFile.path` in that policy sets the destination
relative to the Harness workspace. The example uses the default inbound
write rule.

```yaml
platformPolicy:
  gatewayExtensions:
    - registrationId: example-transfer
      id: sample-file
      sha256: d6f839120dc57782ca71cf3c2d4c032e21a191e4a679026dbf779d819d92a778
      harnessFile:
        path: media/inbound/openclaw-staged-example/payload.bin
```

Only Installation operators can change code or grants. An authorized deployer
starts the Agent revision with its approved extensions. The Gateway adapter
carries out approved background requests on behalf of the revision and
extension. It records the revision, registration, extension ID, and outcome
in operational events.

An extension runs with the Gateway process's authority. The grant limits
actions through the adapter. Review the module as privileged code.

### Load the approved bytes

1. At startup the API and Worker validate the YAML as
   `PlatformManifestSource`. Require exactly one of `inline` or `file`
   per entry and reject unknown or duplicate capability requests. Accept a
   single self-contained UTF-8 ES module. Resolve a sibling `.mjs` file
   under the trusted manifest mount. Reject traversal, external links,
   unsafe ownership, URLs and invalid bytes. Hash the decoded module
   bytes and retain them by SHA-256 in the local registration. The
   controller never evaluates the source or installs dependencies.
2. To build the normalized `PlatformManifest` for a selected registration,
   match its registration ID, extension ID, and SHA-256 against
   Installation policy. Resolve each requested `harnessFile.write` to a
   matching `harnessFile` grant with a valid path. Refuse the deployment
   before handoff when the approval or a required grant is missing. A policy
   grant alone does not enable the helper. Validate the normalized manifest
   before OCC copies it into the admission input. The revision snapshot
   keeps only each extension's ID, digest, and matched grant.
   Before stopping a predecessor, Compute checks all plugin IDs, paths,
   policy, and deployment authority. Reject conflicts with existing plugins,
   explicit denies, or disabled plugins.
3. Compute stages the approved module and generated plugin manifest in a
   revision-owned immutable ConfigMap mounted read-only on the Gateway.
   Enable the exact directory and ID in OpenClaw. Preserve existing plugin
   permissions. Verify the running registry loaded the expected code.
   A successful mount alone cannot establish readiness.
4. Editing either source requires a new approval, reload and deployment.
   Repair uses the pinned copy. A lost copy can be rebuilt only from matching
   bytes. A failed preflight leaves the serving revision intact. If startup
   fails after handoff, clean up the candidate. Recovery may require a new
   deployment.

### Write a file through the paired node

The Gateway-side helper is new. The paired connection, Harness node, and
File Transfer command already exist.

```mermaid
flowchart TB
  subgraph Gateway["Agent Gateway Pod"]
    A["Mounted sidecar output"] -.-> B["Approved Gateway extension"]
    B -.->|registers file reader| C["OCE Gateway adapter"]
    C -.->|file.write| D["File Transfer plugin"]
  end
  subgraph Harness["Dedicated Harness"]
    E["Existing paired node"] -->|writes| F["Approved workspace path"]
  end
  D -->|existing node connection| E
```

OCE calls `register(api, { provideFile })` when the extension requests
`harnessFile.write` and the revision carries the matching grant. The
helper accepts one reader.

```ts
type HarnessFileReader = () => Promise<Uint8Array | null>;
type ProvideFile = (read: HarnessFileReader) => void;
```

OCE calls the reader after pairing, on reconnect, and every five seconds
with at most one read-and-write cycle in flight per grant. The reader
returns the current bytes or `null` to skip the poll. A rejected read
leaves the last file in place. Retry on the next poll. File delivery runs
after deployment and does not gate Gateway or Harness readiness.

The OCE Gateway adapter opens a backend connection to the local OpenClaw
Gateway with the per-Agent Gateway password provisioned by Kubernetes
Compute. Request only `operator.write` and confirm the authenticated session
grants it before sending bytes. The existing `operator.read` loopback probe
continues to read plugin status. [OCE loopback probe](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts)
· [OpenClaw RPC scopes](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/gateway/method-scopes.ts#L150-L159)

The adapter selects the current revision's enrolled node and resolves the
approved path under its workspace. It dispatches `node.invoke` for
`file.write` through the normal command and File Transfer policy checks.
The adapter holds the connection and credentials. The extension supplies
only bytes through `provideFile`. If authentication fails or the session
lacks `operator.write`, record the failure and wait for the next poll.
[OpenClaw's plugin service API limits node calls to the command owner](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/service-nodes.ts#L46-L71).

Reject absolute paths, traversal, symlink escapes, denied destinations, and
payloads above the existing File Transfer limits. Skip a write when the
revision or enrolled node is no longer current. For each destination on the
current node connection, the adapter keeps the last acknowledged SHA-256
in memory. Skip a write when the bytes match that digest. Record a digest
only after a successful acknowledgement from the current connection. If a
dispatched write fails or has an unknown outcome, clear the digest and retry
with the current bytes on the next poll. Report failures without logging
file bytes.

On node reconnect, clear the digest and publish the current bytes once
after valid enrollment, even if the bytes match the last acknowledged
write on the old connection. Ignore late acknowledgements from the old
connection. Stop the reader when the extension unloads.

The file follows workspace permissions and retention. File Transfer
[can overwrite an existing file in place](https://github.com/openclaw/openclaw/blob/bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca/extensions/file-transfer/src/node-host/file-write.ts#L209-L245).
The application owns coordination with readers, expiry, and deletion.
Stop and replacement use the existing workload teardown without a separate
file-write drain. A dispatched write can finish or be interrupted, and the
caller can lose the acknowledgement even if the file changed. The workspace
can retain the file after Stop or detach.

For a Kerberos use case, the sidecar retains its broker token and keytab.
The customer decides which tickets to export and configures its local
client to use the resulting file. Processes with workspace read access can
copy the file. Removing a copy from the workspace cannot recall copies
already made.

## Interface changes

### APIs

No changes to HTTP or CLI inputs. `provideFile` is the in-process interface
defined above for modules with an approved file grant.

### IAM

No changes. Existing deployment admission, node pairing, and File Transfer
authorization apply to the selected Agent and destination.

### Database entities

The existing `AgentRevision.platform` JSON snapshot gains extension IDs,
digests, and optional approved destination paths. Keep source bytes and
file contents out of the snapshot and operational logs.

### Driver contracts

Use separate schemas for the operator's YAML and the normalized manifest.
`ExistingPlatformManifest` below denotes the
[current Platform manifest type](../../packages/contracts/src/drivers/platform/index.ts#L52-L91).
Both shapes keep its other fields and the existing Gateway container fields.
Extend Installation policy with the optional field
`gatewayExtensions?: readonly GatewayExtensionApproval[]`.

```ts
type GatewayExtensionCapability = "harnessFile.write";

type GatewayExtensionSource = {
  readonly id: string;
  readonly requires?: readonly GatewayExtensionCapability[];
} & (
  | { readonly inline: string; readonly file?: never }
  | { readonly file: string; readonly inline?: never }
);

interface HarnessFileGrant {
  readonly path: string;
}

interface GatewayExtensionApproval {
  readonly registrationId: string;
  readonly id: string;
  readonly sha256: string;
  readonly harnessFile?: HarnessFileGrant;
}

interface GatewayExtensionDescriptor {
  readonly id: string;
  readonly sha256: string;
  readonly harnessFile?: HarnessFileGrant;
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

The `file` form names a sibling `.mjs` file. A grant path names a workspace
file and remains subject to the existing File Transfer path policy.
`PlatformBinding.manifest` exposes the normalized shape.
[OCC admission](../../packages/occ/src/agent-deployment-admission.ts#L1620-L1672)
checks the selected binding against Installation policy before copying it
into the input for `Compute.admitPlatform`. Admission freezes that same
shape in `PlatformSnapshot.manifest`. Inline source, source file names,
and capability requests stay out of the snapshot. Only a matching grant
can add a destination from Installation policy.

`prepareRevision(context: PlatformRevisionContext): GatewayContribution`
keeps its signature. It validates the frozen manifest against the
normalized schema and returns that shape in `GatewayContribution.manifest`.
The registration ID remains on `GatewayContribution`. Compute loads the
module by the approved digest. The Sandbox Driver continues to provision
its existing Harness.

## Simplifications

Reuse Platform registration, immutable revision inputs, the Gateway loader,
and the existing File Transfer plugin and node. Scope the grant to one
destination per extension. Use the existing authorization and retention
rules for that path.

## Acceptance Criteria

Use a synthetic binary file for the generic transfer checks.

- **AC-1** Deploy each source form and verify both load the same approved
  module digest. Verify the frozen manifest contains only the approved
  extension descriptor. An unselected Agent and the Harness load no
  customer code.
- **AC-2** Refuse ambiguous sources, path escapes, digest mismatches,
  plugin collisions, and missing required grants before stopping a healthy
  predecessor. Refuse transfers for a session without `operator.write`, a
  denied destination, or a disconnected or stale node. Verify a policy
  grant alone leaves `provideFile` unavailable.
- **AC-3** Verify the backend adapter receives `operator.write` and uses
  existing node and File Transfer policy on native Kubernetes and OpenShell.
  Verify byte-for-byte initial and updated writes without redeployment.
  Verify unchanged bytes cause no repeat write after acknowledgement and
  that an unconfirmed write is retried. Include an otherwise eligible
  OpenShell deployment with `development` omitted.
- **AC-4** Disconnect and reconnect the node with unchanged source bytes.
  Verify those bytes are republished only after valid current enrollment.
  Verify the retired adapter sends no new writes after Stop or replacement,
  and that detach ends publication. Verify workspace retention applies.
  An already dispatched write can have an unknown outcome.

## Delivery and verification

The [implementation plan](../plans/20261217-gateway-extensions.md) covers
extension loading and generic file delivery. Verify Kerberos separately
with the intended broker, KDC, and client.

## Rationale and alternatives

A custom Gateway image works for fixed plugins but requires a rebuild for
each release. The stock file-transfer path supports ordinary workspace files.
An application that needs private credentials outside that workspace needs a
different delivery design.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-21 10:37 PST — Specify acknowledged write deduplication, reconnect publication, and existing Stop behavior. (41357bc8b)

- 2026-12-21 10:30 PST — Define the source and normalized Platform manifest types and the admission boundary. (b8e91a8c9)

- 2026-12-21 10:29 PST — Define extension capability requests and Gateway adapter authority. (28e13dc88)

- 2026-12-21 09:47 PST — Reuse Harness node file transfer for generic writes under existing admission rules. (4d2abd2f9)

- 2026-12-17 17:22 PST — Propose operator-installed Gateway extensions and a private Harness receiver. (4d2abd2f9)
