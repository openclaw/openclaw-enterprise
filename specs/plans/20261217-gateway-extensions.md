---
rfc: ../rfcs/20261217-gateway-extensions.md
---

# Deliver Gateway extensions and Harness files

- **ID** RFC-20261217-gateway-extensions
- **Delivery status** Planned
- **Source baseline** [OCE 0fb6b3731](https://github.com/openclaw/openclaw-enterprise/commit/0fb6b373190798684ee404ee114b565d235d9e66) and [pinned OpenClaw](../../deploy/runtime/openclaw-source.json)
- **Authority** [Proposed design](../rfcs/20261217-gateway-extensions.md#proposal)

## Outcome and scope

An Installation operator can install a trusted inline module in the
Gateway of an Agent that selects a Platform Driver. Use the
[RFC example](../rfcs/20261217-gateway-extensions.md#write-a-file-through-the-paired-node)
to verify that an extension can publish binary data directly to the
Agent's dedicated Harness.

## Requirements and design

| Requirement                                                           | Owner                                                     | Proof      |
| --------------------------------------------------------------------- | --------------------------------------------------------- | ---------- |
| Compute the module digest and pin the code to the revision            | Platform registration and OCC admission                   | AC-1       |
| Reject invalid inputs and plugin conflicts before handoff             | API, Worker, and Kubernetes Compute                       | AC-2       |
| Enforce node permissions and destination rules                        | OpenClaw Gateway and File Transfer                        | AC-2       |
| Publish and update a workspace file on both Harness types             | Reference extension and paired node                       | AC-3       |
| Retry unconfirmed writes, skip duplicates, and republish on reconnect | Reference extension                                       | AC-3, AC-4 |
| Stop publication when the service unloads                             | OpenClaw service scheduler and existing workload teardown | AC-4       |

## Implementation

### 1. Load trusted modules on the Gateway

**Deliverable** A selected Agent runs a Gateway-only service from the
operator's Platform manifest. Keep Installation policy unchanged. Anyone
who can edit the manifest can supply privileged Gateway code.

1. Implement the [source and frozen types](../rfcs/20261217-gateway-extensions.md#driver-contracts)
   in the [Platform schemas](../../packages/contracts/src/drivers/platform/index.ts).
   Extend only `gateway`. The [loader](../../apps/controller/src/drivers/platform/manifest.ts)
   accepts only `id` and a nonempty `inline` string per extension. Reject
   duplicate IDs, unknown fields, malformed UTF-8, and NUL. Apply the existing
   [inline credential check](../../apps/controller/src/drivers/inline-credential.ts)
   to the decoded source. Keep manifest ownership, mode, and 256 KiB size checks.
2. At startup, the API and Worker each compute SHA-256 over the exact UTF-8
   bytes of each decoded `inline` string, including any final newline. Keep
   the bytes locally by digest. Replace each source entry with `{ id, sha256 }`
   in `PlatformBinding.manifest`. [OCC](../../packages/occ/src/agent-deployment-admission.ts)
   freezes this normalized manifest and its digest for both deployment paths.
3. Before handoff, the [Worker](../../apps/controller/src/worker.ts) verifies
   that the local module matches the digest in the revision. Refuse the
   candidate if the bytes are missing or differ. [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
   writes the verified bytes to `index.mjs` in a revision-owned immutable
   ConfigMap. Generate `openclaw.plugin.json` with the extension ID, startup
   activation, and an empty object schema with `additionalProperties: false`.
   Mount the directory read-only outside retained storage on the Gateway. Refuse
   size overflow before handoff. The standard [module loader](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/module-export.ts#L15-L37)
   calls `register(api)` directly.
4. In the [launcher](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts),
   compose `plugins.load.paths`, `plugins.entries` and any restrictive
   `plugins.allow` with the audit, MCP and File Transfer plugins.
   Enable each extension by ID. Preserve the meaning of an empty allowlist.
   Reject ID, directory, deny, and disabled-entry conflicts at preflight
   and launch. Check the loaded ID, origin, registry generation and service
   startup after spawn. Record revision, registration, extension ID,
   computed module digest, and outcome through the Platform audit path.
   Omit source and file bytes from logs.

### 2. Write through the existing Harness node

**Deliverable** The inline example writes and updates a synthetic file on
native Kubernetes and OpenShell. Run this step after the Gateway can load
a module from step 1.

1. Deploy the RFC example with the existing Platform registration and
   permission to mount `sample-export`. The inline module sets its own
   destination to `media/inbound/openclaw-staged-example/payload.bin`.
   Keep the existing File Transfer path rules.
2. Use the [existing workspace binding](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts#L3190-L3224)
   for `main`. Match its `nodeId` against the connected nodes and resolve
   the destination under `remoteRoot`. Verify a background call to
   [`api.runtime.nodes.invoke`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/gateway/server-plugins.ts#L237-L285)
   sends `file.write` with `operator.write` authority through the normal
   pairing, command and [File Transfer checks](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/extensions/file-transfer/src/shared/node-invoke-policy.ts#L267-L351).
   Check a real binary write on each Harness before exercising updates.
   OpenShell uses the [existing provider and node route](../../docs/reference/drivers/openshell-sandbox/harness-providers.md#dedicated-runtime-providers).
3. Exercise the same module against a test sidecar that updates
   `payload.bin` in a memory volume at the same mount path. Keep the
   [service schedule](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/docs/plugins/sdk-runtime/gateway-and-nodes.md#L13-L59),
   source read, digest comparison, acknowledgement, and retry logic inside
   the extension. Verify the SDK supplies a connection time on both Harness
   types so the example can distinguish a reconnect between polls.

## Updates and recovery

To change the destination, edit the inline module, reload the manifest,
and deploy a new revision. Repair uses the revision's pinned copy. If that
copy is lost, rebuild it only from bytes that match the frozen digest.
On a failed launch, clean up the candidate and its revision-owned files.

The reference service retries with the current bytes after an unconfirmed
write. A changed connection time or observed disconnect invalidates the
previous acknowledgement. The next connected poll republishes the file.
A late reply for an old connection cannot suppress that write.

Unload cancels scheduled work. Keep the existing Stop and replacement
sequence. A dispatched write can finish or be interrupted. A lost reply
leaves its outcome unknown. The application coordinates readers, expiry
and deletion under existing workspace retention rules.

## Verification

Use the [RFC acceptance criteria](../rfcs/20261217-gateway-extensions.md#acceptance-criteria).
Record IDs, outcomes, write counts and timing. Keep source and payloads
out of the evidence.

| Criteria | Checks to run                                                                                                                                                                                                                                                                                                                                                                             | Result  |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| AC-1     | Deploy through the Agent workflow using only `id` and `inline`. Compare the digest of the decoded module with the revision, staged bytes, and audit record. Check the Harness and an unselected Agent for absence of the module. Change the destination in code and verify the old revision keeps its copy.                                                                               | Planned |
| AC-2     | Extend [conformance coverage](../../tests/conformance/platform-driver.test.ts) for absent code, file references, extra fields, duplicate IDs, credentials, and plugin conflicts. Load different code under the same ID on the Worker and verify refusal before handoff. Check denied commands and a disallowed path hardcoded in the extension.                                           | Planned |
| AC-3     | Use the real [native](../../tests/integration/platform-driver-real.test.ts) and [OpenShell](../../tests/integration/openshell-withdrawal-real.test.ts) lanes. Omit `development` on an eligible OpenShell deployment. Verify the background caller, compare initial and updated bytes, and count writes across unchanged polls. Drop a reply and verify retry even if the source reverts. | Planned |
| AC-4     | Reconnect the same node between polls. Confirm one fresh write on the new connection even with unchanged content. Check that the service ignores unrelated nodes. Stop, replace and detach with a write in flight. Verify the retired service starts no new writes and workspace retention applies.                                                                                       | Planned |

**Separate Kerberos qualification.** Use a disposable realm, the intended
broker and a local client. Verify the issued service tickets work through
renewal and expiry. Check the client's behavior during updates and confirm
the keytab and broker token remain in the sidecar.

## Rollout and rollback

Enable one inline service, then qualify the reference extension
on native Kubernetes and OpenShell. Update the
[Platform reference](../../docs/reference/drivers/platform.md) with the
verified setup and File Transfer policy requirements.

To roll back, deploy the prior selection or detach the Platform Driver.
Verify that publication has stopped. Handle retained files according to
the application and workspace retention policy.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-21 11:38 PST — Pin modules from the operator's manifest and verify the destination set by the extension. (3834be6d6)

- 2026-12-21 10:58 PST — Plan inline-only loading and verify file delivery through the reference extension. (260be6985)

- 2026-12-21 10:37 PST — Plan acknowledged write deduplication and verify reconnect and Stop behavior. (41357bc8b)

- 2026-12-21 10:29 PST — Define extension capability requests and Gateway adapter authority. (28e13dc88)

- 2026-12-21 09:54 PST — Plan generic file delivery through the existing Harness node. (0fb6b3731)

- 2026-12-17 17:24 PST — Plan Gateway loading, paired delivery and separate Kerberos qualification. (4d2abd2f9)
