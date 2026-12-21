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
loads it as an OpenClaw plugin in the selected Agent's Gateway. An optional
grant lets the extension write one approved file to the Agent's dedicated
Harness through its existing paired node and File Transfer plugin.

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
      file: sample-file.mjs
```

Alternatively, put the same module in `inline`. This example reads a binary
file supplied by a sidecar. To use the file form, save the decoded `inline`
value as `sample-file.mjs`.

```yaml
gateway:
  extensions:
    - id: sample-file
      inline: |
        import { readFile } from "node:fs/promises"

        export default function register(api, { provideFile }) {
          if (api.registrationMode !== "full") return
          provideFile(() => readFile("/run/platform/export/payload.bin"))
        }
```

The Installation policy pins the decoded UTF-8 module bytes, including one
final newline. The optional `harnessFile` grant names one file relative to the
Harness workspace. The example uses a path under the default inbound write
rule. For a Gateway-only plugin, omit the grant and use `register(api)`.

```yaml
platformPolicy:
  gatewayExtensions:
    - registrationId: example-transfer
      id: sample-file
      sha256: d6f839120dc57782ca71cf3c2d4c032e21a191e4a679026dbf779d819d92a778
      harnessFile:
        path: media/inbound/openclaw-staged-example/payload.bin
```

Only Installation operators can change code or grants. An extension runs with
the Gateway process's authority. Review the module as privileged code.

### Load the approved bytes

1. At startup the API and Worker require exactly one of `inline` or `file`
   per entry. Accept a single self-contained UTF-8 ES module. Resolve a
   sibling `.mjs` file under the trusted manifest mount. Reject traversal,
   external links, unsafe ownership, URLs and invalid or unapproved bytes.
   The controller never evaluates the source or installs dependencies.
2. Admission matches the registration, extension ID and SHA-256 against
   policy. Freeze the resolved ID, digest and optional grant in the revision.
   Before stopping a predecessor, Compute checks all plugin IDs, paths,
   policy, and deployment authority together. Reject
   conflicts with existing plugins, explicit denies or disabled plugins.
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

OCE generates the entry point that calls `register(api, { provideFile })`
for a module with a file grant. The helper accepts one reader.

```ts
type HarnessFileReader = () => Promise<Uint8Array | null>;
type ProvideFile = (read: HarnessFileReader) => void;
```

OCE calls the reader after pairing, on reconnect, and every five seconds
with at most one read in flight. The reader returns bytes to write or
`null` to skip the write. A rejected read leaves the last file in place.
Retry on the next poll. File delivery runs after deployment and does not
gate Gateway or Harness readiness.

The OCE Gateway adapter selects the current revision's enrolled node. It
resolves the grant path within that node's workspace and invokes the
existing `file.write` command through the authenticated Gateway
`node.invoke` path. File Transfer applies its existing caller, command,
and path checks. The extension supplies bytes through `provideFile`.
OCE retains the destination, node identity, and operator connection.
[The plugin service SDK scopes node calls to the command owner](https://github.com/openclaw/openclaw/blob/bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca/src/plugins/service-nodes.ts#L46-L71).
The adapter uses the regular authorized dispatch path.

Reject absolute paths, traversal, symlink escapes, denied destinations, and
payloads above the existing File Transfer limits. Skip a write when the
revision or enrolled node is no longer current. Report a refusal or transport
failure without logging file bytes. Retry on the next poll for the current
node. Stop the reader when the extension unloads.

The file follows workspace permissions and retention. File Transfer
[can overwrite an existing file in place](https://github.com/openclaw/openclaw/blob/bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca/extensions/file-transfer/src/node-host/file-write.ts#L209-L245).
The application owns coordination with readers, expiry, and deletion.
The workspace can retain the file after Stop or detach.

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

Extend `gateway` in the operator's
[Platform manifest](../../packages/contracts/src/drivers/platform/index.ts)
with the optional field `extensions?: readonly GatewayExtensionSource[]`.
Extend Installation policy with the optional field
`gatewayExtensions?: readonly GatewayExtensionApproval[]`.

```ts
type GatewayExtensionSource =
  | { readonly id: string; readonly inline: string; readonly file?: never }
  | { readonly id: string; readonly file: string; readonly inline?: never };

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
```

The `file` form names a sibling `.mjs` file. A grant path names a workspace
file and remains subject to the existing File Transfer path policy.
`prepareRevision(context: PlatformRevisionContext): GatewayContribution`
keeps its signature. The returned `manifest.gateway.extensions` field
contains the optional readonly list of resolved `GatewayExtensionDescriptor`
values. The registration ID remains on `GatewayContribution`. An omitted
grant installs the module without a file reader. Compute loads the module on
the Gateway. The Sandbox Driver continues to provision its existing Harness.

## Simplifications

Reuse Platform registration, immutable revision inputs, the Gateway loader,
and the existing File Transfer plugin and node. Scope the grant to one
destination per extension. Use the existing authorization and retention
rules for that path.

## Acceptance Criteria

Use a synthetic binary file for the generic transfer checks.

- **AC-1** Deploy each source form and verify both load the same approved
  module digest. An unselected Agent and the Harness load no customer code.
- **AC-2** Refuse ambiguous sources, path escapes, digest mismatches, and
  plugin collisions before stopping a healthy predecessor. Refuse transfers
  for denied destinations, disconnected nodes, and stale revisions.
- **AC-3** Use the existing node and File Transfer plugin on native
  Kubernetes and OpenShell. Verify byte-for-byte initial and updated writes
  without redeployment. Include an otherwise eligible OpenShell deployment
  with `development` omitted.
- **AC-4** Disconnect and reconnect the node, then stop or detach the Agent.
  Verify a valid current enrollment is needed to resume delivery, that
  unloading stops publication, and that the file follows workspace retention.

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

- 2026-12-21 09:47 PST — Reuse Harness node file transfer for generic writes under existing admission rules. (4d2abd2f9)

- 2026-12-17 17:22 PST — Propose operator-installed Gateway extensions and a private Harness receiver. (4d2abd2f9)
