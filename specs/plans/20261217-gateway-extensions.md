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
| Approve inline code and pin settings for the revision                 | Platform registration and OCC admission                   | AC-1       |
| Reject invalid inputs and plugin conflicts before handoff             | API, Worker, and Kubernetes Compute                       | AC-2       |
| Enforce node permissions and destination rules                        | OpenClaw Gateway and File Transfer                        | AC-2       |
| Publish and update a workspace file on both Harness types             | Reference extension and paired node                       | AC-3       |
| Retry unconfirmed writes, skip duplicates, and republish on reconnect | Reference extension                                       | AC-3, AC-4 |
| Stop publication when the service unloads                             | OpenClaw service scheduler and existing workload teardown | AC-4       |

## Implementation

### 1. Load trusted modules on the Gateway

**Deliverable** A selected Agent runs a Gateway-only service with its
approved configuration.

1. Implement the [source and frozen types](../rfcs/20261217-gateway-extensions.md#driver-contracts)
   in the [Platform schemas](../../packages/contracts/src/drivers/platform/index.ts).
   Extend only `gateway`. The [loader](../../apps/controller/src/drivers/platform/manifest.ts)
   accepts `id` and a nonempty `inline` string per source entry. Reject
   duplicate IDs, unknown fields, malformed UTF-8, NUL, and known inline
   credentials. Keep the existing manifest file ownership, mode, and
   256 KiB size checks. Hash the exact UTF-8 bytes of each decoded string
   without trimming. Retain those bytes locally by digest.
2. Extend [Installation policy](../../apps/controller/src/drivers/platform/gateway-policy.ts)
   with approvals keyed by registration ID, extension ID, and SHA-256.
   Accept an optional JSON object as `config`. Apply the existing
   [inline credential check](../../apps/controller/src/drivers/inline-credential.ts)
   to the decoded keys and values. Reject duplicate approvals. Resolve
   the matching approval into a descriptor for `PlatformBinding.manifest`.
   [OCC](../../packages/occ/src/agent-deployment-admission.ts) checks the
   match and freezes the normalized manifest for both deployment paths.
   Include settings in the manifest digest. Refuse missing or changed
   approvals before handoff.
3. The [Worker](../../apps/controller/src/worker.ts) resolves the pinned
   source. Verify the digest before [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
   writes the inline bytes to `index.mjs` in a revision-owned immutable
   ConfigMap. Only Compute creates this file.
   Generate `openclaw.plugin.json` with the approved ID, startup activation,
   and an object schema that accepts the approved configuration. Mount the
   directory read-only outside retained storage on the Gateway. Refuse
   size overflow before handoff. The standard [module loader](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/module-export.ts#L15-L37)
   calls `register(api)` directly.
4. In the [launcher](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts),
   compose `plugins.load.paths`, `plugins.entries` and any restrictive
   `plugins.allow` with the audit, MCP and File Transfer plugins. Set
   `plugins.entries[id].config` from the frozen descriptor so the plugin
   receives `api.pluginConfig`. Preserve the meaning of an empty allowlist.
   Reject ID, directory, deny, and disabled-entry conflicts at preflight
   and launch. Check the loaded ID, origin, registry generation and service
   startup after spawn. Record revision, registration, ID, approved module
   digest, and outcome through the Platform audit path. Omit code, settings,
   and file bytes from logs.

### 2. Write through the existing Harness node

**Deliverable** The inline example writes and updates a synthetic file on
native Kubernetes and OpenShell. Run this step after the Gateway can load
a module from step 1.

1. Deploy the RFC manifest and matching Installation approval. Verify the
   registered service gets `config.destination` from policy. The extension
   validates the relative path at registration. OCE treats the settings as
   plugin data. OpenClaw enforces actual write access.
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

Deploy a new revision for a changed module or configuration. Repair uses
the frozen settings and digest. If the staged module is lost, rebuild it
only from identical bytes. On a failed launch, clean up the candidate and
its revision-owned files.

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
| AC-1     | Deploy through the Agent workflow. Compare the approved digest and configuration with the snapshot and running service. Check the Harness and an unselected Agent for absence of the module. Change the settings and verify the old revision keeps its copy.                                                                                                                              | Planned |
| AC-2     | Extend [conformance coverage](../../tests/conformance/platform-driver.test.ts) for absent inline code, file references, duplicates, credential literals, digest mismatch and plugin conflicts. Verify refusal before handoff. Check invalid sample settings at registration and denied commands and paths at dispatch.                                                                    | Planned |
| AC-3     | Use the real [native](../../tests/integration/platform-driver-real.test.ts) and [OpenShell](../../tests/integration/openshell-withdrawal-real.test.ts) lanes. Omit `development` on an eligible OpenShell deployment. Verify the background caller, compare initial and updated bytes, and count writes across unchanged polls. Drop a reply and verify retry even if the source reverts. | Planned |
| AC-4     | Reconnect the same node between polls. Confirm one fresh write on the new connection even with unchanged content. Check that the service ignores unrelated nodes. Stop, replace and detach with a write in flight. Verify the retired service starts no new writes and workspace retention applies.                                                                                       | Planned |

**Separate Kerberos qualification.** Use a disposable realm, the intended
broker and a local client. Verify the issued service tickets work through
renewal and expiry. Check the client's behavior during updates and confirm
the keytab and broker token remain in the sidecar.

## Rollout and rollback

Enable one approved inline service, then qualify the reference extension
on native Kubernetes and OpenShell. Update the
[Platform reference](../../docs/reference/drivers/platform.md) with the
verified setup and File Transfer policy requirements.

To roll back, deploy the prior selection or detach the Platform Driver.
Verify that publication has stopped. Handle retained files according to
the application and workspace retention policy.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-21 10:58 PST — Plan inline-only loading and verify file delivery through the reference extension. (260be6985)

- 2026-12-21 10:37 PST — Plan acknowledged write deduplication and verify reconnect and Stop behavior. (41357bc8b)

- 2026-12-21 10:29 PST — Define extension capability requests and Gateway adapter authority. (28e13dc88)

- 2026-12-21 09:54 PST — Plan generic file delivery through the existing Harness node. (0fb6b3731)

- 2026-12-17 17:24 PST — Plan Gateway loading, paired delivery and separate Kerberos qualification. (4d2abd2f9)
