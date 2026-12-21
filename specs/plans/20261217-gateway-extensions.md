---
rfc: ../rfcs/20261217-gateway-extensions.md
---

# Deliver Gateway extensions and Harness files

- **ID** RFC-20261217-gateway-extensions
- **Delivery status** Implemented
- **Source baseline** [OCE 0fb6b3731](https://github.com/openclaw/openclaw-enterprise/commit/0fb6b373190798684ee404ee114b565d235d9e66) and [pinned OpenClaw](../../deploy/runtime/openclaw-source.json)
- **Authority** [Proposed design](../rfcs/20261217-gateway-extensions.md#proposal)

## Outcome and scope

An Installation operator can install a trusted inline module in the
Gateway of an Agent that selects a Platform Driver. Use the
[RFC example](../rfcs/20261217-gateway-extensions.md#write-a-file-through-the-paired-node)
to verify that an extension can publish binary data directly to the
Agent's dedicated Harness.

## Requirements and design

| Requirement                                                      | Owner                                        | Proof      |
| ---------------------------------------------------------------- | -------------------------------------------- | ---------- |
| Pin the module and verify it before replacement                  | Platform registration and Kubernetes Compute | AC-1, AC-2 |
| Confirm plugin activation in the current registry                | Gateway launcher                             | AC-1       |
| Expose only the enrolled workspace node for this revision        | Gateway launcher                             | AC-2       |
| Enforce command and destination rules                            | OpenClaw Gateway and File Transfer           | AC-2       |
| Create test data, publish changes, retry and suppress duplicates | Reference extension                          | AC-3, AC-4 |
| Repair and retire the module with the revision                   | Kubernetes Compute                           | AC-4       |

## Implementation

### 1. Load trusted modules on the Gateway

**Deliverable** A selected Agent runs a Gateway plugin from the operator's
Platform manifest. Installation policy stays unchanged. Anyone who can
edit the manifest can supply privileged Gateway code.

1. Implement the [source and frozen types](../rfcs/20261217-gateway-extensions.md#driver-contracts)
   in the [Platform schemas](../../packages/contracts/src/drivers/platform/index.ts).
   Extend only `gateway`. The [loader](../../apps/controller/src/drivers/platform/manifest.ts)
   accepts only `id` and a nonempty `inline` string per extension. Reject
   duplicate IDs, unknown fields, malformed UTF-8, and NUL. Apply the existing
   [inline credential check](../../apps/controller/src/drivers/inline-credential.ts)
   to the decoded source. Keep manifest ownership, mode, and 256 KiB size checks.
2. At API and Worker startup, compute SHA-256 over each decoded `inline`
   string's UTF-8 bytes, including any final newline. Store `{ id, sha256 }`
   in `PlatformBinding.manifest`. [OCC](../../packages/occ/src/agent-deployment-admission.ts)
   freezes the normalized manifest for both deployment paths.
   During [Installation composition](../../apps/controller/src/composition/installation-config.ts#L2023-L2026),
   inject the [read-only lookup](../rfcs/20261217-gateway-extensions.md#driver-contracts)
   into Kubernetes Compute. Resolve only the exact registration, extension
   ID, and digest from that process's loaded manifests. Keep source out
   of `GatewayContribution`, `AgentRevision`, arguments, and logs.
3. Extend [Gateway snapshot rendering](../../apps/controller/src/drivers/compute/kubernetes/index.ts#L15363-L15402)
   with one UTF-8 data entry per distinct digest, keyed by `extension-<sha256>`.
   Keep these entries separate from `openclaw.json`. Count them in the
   [1 MiB admission check](../../docs/reference/drivers/compute-admission.md#gateway-configmap-size).
   On the Worker, check the bytes in [Compute.admitPlatform](../../apps/controller/src/drivers/compute/kubernetes/index.ts#L7630-L7647)
   before [stopping any predecessor](../../apps/controller/src/worker.ts#L3122-L3147).
   Recompute each digest. Missing or different source blocks a new deployment.
   For a new snapshot, render the same configuration used at preparation
   with the Worker's audit target, tracing settings and CA certificates.
   A change since API admission must still fit the limit. Reuse the verified
   bytes in the [immutable Gateway snapshot](../../apps/controller/src/drivers/compute/kubernetes/index.ts#L8172-L8193).
4. Use a separate volume projection from the same ConfigMap to expose the
   selected module keys only to the Gateway's
   [prepare-private-state](../../apps/controller/src/drivers/compute/kubernetes/index.ts#L18223-L18241)
   init container. Verify the mounted bytes against the revision digests.
   Use the Platform name check for IDs and reject collisions across all
   selected Drivers. On each init attempt, rebuild only the private
   `/runtime-state/extensions` subtree. Create one directory per plugin ID.
   Set mode `0700` on the subtree root and each plugin directory. Set mode
   `0400` on `index.mjs` and `openclaw.plugin.json`. Generate the latter
   with the ID, `activation.onStartup: true` and an object
   `configSchema` with `additionalProperties: false`. Mount the prepared
   subtree read-only in the Gateway with `subPath: extensions`. This avoids
   loading from a
   [world-writable volume root](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/plugins/discovery.ts#L123-L193).
5. Compose `plugins.load.paths`, `plugins.entries` and restrictive
   `plugins.allow` with the audit, MCP and File Transfer plugins. Preserve
   empty allowlist semantics. Reject ID, mount, deny, and disabled-entry
   conflicts before handoff and at launch. Reserve the pinned runtime's
   plugin IDs and aliases. Reject unverified plugin load paths. Before
   handoff, reject unmanaged Gateways and configurations
   without a generated password reference for the live registry check.
   Check that each ID resolves
   to its staged directory. Generalize the existing
   [registry probe](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts#L3504-L3540)
   to check each expected ID after spawn or reload. Readiness and workspace
   polling can share one pending request within a Gateway generation.
   Discard stale replies. Require `active` and no reported service failure.
   A hook-only plugin needs no service. Verify delivery separately.
6. [Audit both deployment paths](../../apps/controller/src/http/agents.ts#L116-L177).
   Record the revision, registration, extension ID, digest and outcome.
   Batch large lists into linked events in the same transaction. Retain
   the authorization evidence once on the deployment event.

### 2. Write through the existing Harness node

**Deliverable** The inline example writes and updates a synthetic file on
native Kubernetes and OpenShell. Run this step after the Gateway can load
a module from step 1.

1. In the [Gateway launcher](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts#L3723-L3769),
   derive `workspaces.main` from the controller-supplied node ID or a
   [binding for the current revision](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts#L3439-L3466).
   For Agents with extensions, clear any stale or preconfigured `main` from
   the effective configuration before plugins run if enrollment is pending.
   Preserve stricter profile checks and explicit denies. Repeat on reload
   and restart.
   Invalidate a lost or changed binding before publishing a new one.
   Leave the saved Agent configuration intact.
2. Deploy the RFC example. The service creates a temporary four-byte file
   in the Gateway and removes it on unload. It needs no sidecar or input
   ConfigMap. Check that it waits for the exact connected node and resolves
   `media/inbound/openclaw-staged-example/payload.bin` under its `remoteRoot`.
   Verify a background call to
   [`api.runtime.nodes.invoke`](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/src/gateway/server-plugins.ts#L237-L285)
   sends `file.write` with `operator.write` through normal pairing, command
   and [File Transfer checks](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/extensions/file-transfer/src/shared/node-invoke-policy.ts#L267-L351).
   OpenShell uses the [existing provider and node route](../../docs/reference/drivers/openshell-sandbox/harness-providers.md#dedicated-runtime-providers).
3. After the first acknowledgement, change the temporary file in the
   Gateway and compare the bytes on the Harness. Verify `connectedAtMs`
   changes on reconnect between polls. The synthetic file is test-only.
   Production extensions read the sidecar's output from a shared mount.

## Updates and recovery

To change the destination, edit the module, reload the manifest, and deploy
a new revision. For repair, use the owned, immutable Gateway snapshot first.
Verify its module keys and digests against the revision, even when accepting
an older configuration rendering. Reject a mismatched copy. Rebuild a
missing snapshot only if the lookup returns matching bytes. Never replace
a pinned module with newer code under the same ID.

Use [existing revision cleanup](../../apps/controller/src/drivers/compute/kubernetes/index.ts#L10553-L10565)
for the Gateway snapshot. The Pod owns the prepared files. No extension
ConfigMap or separate cleanup hook is needed.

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

The [live workflow](../../tests/helpers/platform-driver-real.mjs) reads the
RFC's YAML block directly. The [transfer checks](../../tests/helpers/platform-gateway-extension.mjs)
compare the file in the Harness container with the sample's output. They
also change the Gateway file and reconnect the same node. The
[observer](../../tests/fixtures/platform/reconnect.py) counts completed writes
in the Harness so that an identical overwrite cannot pass unnoticed.

Use the [two Platform Driver cases](../../docs/testing/ci.md#platform-driver).
Start a separate extension whose service throws a known error. Verify that
error in the live registry before the deployment deadline. OCC can select
a revision before activation, so check readiness and deployment status.
After failure, verify the pointer, Pods and snapshot are gone.

For retirement, [hold a read lease](../../tests/fixtures/platform/hold-write.py)
on a second file. Request Stop or replacement when the real overwrite
signals a lease break. On the successor, check the RFC file separately
and watch for writes to the second file after replacing its contents.

### Verification record

- **AC-1** The live registry listed `observe-start` (a hook without a service),
  `sample-file` and `write-during-stop` as active. Digests matched in the
  saved revision, deployment audit event, immutable snapshot and staged
  files. The Harness received no module. A separate `fail-start` plugin
  reported `service-failed` and the expected startup error. Its Gateway
  stayed unready. [Launcher tests](../../tests/conformance/plugin-runtime-policy-workspace-poll-cases.ts)
  also verified that a service failure invalidates earlier readiness.
- **AC-2** [Manifest tests](../../tests/conformance/platform-driver.test.ts)
  rejected malformed modules, file references, credential literals and
  duplicate IDs. [Compute tests](../../tests/conformance/kubernetes-compute.test.mjs)
  refused plugin aliases, unverified load paths, denied tracing, missing
  registry credentials, an unmanaged Gateway and source mismatches.
  The Worker accepted exactly 1 MiB and rejected one extra byte when
  tracing changed after API admission. The launcher and RFC service made
  zero writes to a connected, write-enabled decoy with a stale binding.
  In a separate live OpenShell check against the bound Gateway API, the node
  command allowlist refused `system.which`. File Transfer refused a write
  at the workspace root with `POLICY_DENIED`. A Harness read confirmed
  the file was absent.
  [PostgreSQL tests](../../tests/integration/postgres-api-request-audit.test.ts)
  verified both deployment paths and guarded replay. The largest case
  preserved all 1,024 descriptors and 60 matching group grants without
  losing audit events.
- **AC-3** Independent reads in the [native Kubernetes](../../tests/integration/platform-driver-real.test.ts)
  and [managed OpenShell](../../tests/integration/openshell-withdrawal-real.test.ts)
  Harnesses matched the initial four bytes and a 17-byte update. Both used
  real model turns. OpenShell omitted `development`. Neither revision
  changed during transfer. The observer counted zero duplicate writes
  across two unchanged polls. A focused test verified retry after a lost
  reply even when the source reverted.
- **AC-4** The same node reconnected with a later `connectedAtMs`.
  The Harness recorded one fresh write and no further writes for 11 seconds.
  Compute repaired a revision after a source change. Only matching bytes
  rebuilt a missing snapshot. A focused test verified that a late reply
  after unload caused no writes to a successor.

The native case passed twice without skips on arm64 k3d. It ran directly
with the Gateway routing fixtures and local authentication. On 2026-12-21
the second run used [`ee9456dc1`](https://github.com/openclaw/openclaw-enterprise/commit/ee9456dc18f9fdfd16f412ad964a0340b8376be0)
and revision `rev_d6cd5a5c-8771-469f-a404-4ee748312b8a`. The Harness
received the 17-byte update at 22:29:35 UTC. Reconnect took 8.26 seconds
to republish. The same Agent served a model turn after a 168-second
Worker outage. The Worker retired a separate failed launch at 22:43:54 UTC.
Replacement began during an overwrite at 22:44:54 UTC. The successor
retained the sample file and received no later writes from the retired
publisher.

The managed OpenShell run used [implementation `347b4bbbc`](https://github.com/openclaw/openclaw-enterprise/commit/347b4bbbc7b5d13866b7728ebcf580b466180988)
and revision `rev_87e37418-6988-4833-9f07-ddc123695455`.
On 2026-12-21 the Harness received the sample at 22:39:46 UTC, the update
at 22:40:11 UTC and one fresh copy after reconnect at 22:40:36 UTC.
The Gateway and Harness Pod UIDs, enrolled node and workspace root stayed
the same. The Harness reported a pending overwrite at 22:40:52 UTC.
Stop removed both Pods and the snapshot by 22:41:11 UTC. The next
Gateway reported the deliberate service failure. Its deployment failed
at 22:43:16 UTC. By 22:43:25 UTC, the Worker had removed both workloads
and the snapshot and cleared the selected revision. The detached successor
reused the workspace claim. It kept the update and its modification time,
loaded no extension and received no retired writes. The selected OpenShell
case passed without skips.

**Separate Kerberos qualification.** Use a disposable realm, the intended
broker and a local client. Verify the issued service tickets work through
renewal and expiry. Check the client's behavior during updates and confirm
the keytab and broker token remain in the sidecar.

## Rollout and rollback

Start with one [inline plugin](../../docs/reference/drivers/platform.md#install-a-gateway-extension).
Check [snapshot size](../../docs/reference/drivers/compute-admission.md#gateway-configmap-size),
verify the registry entry and confirm delivery at the intended destination.

To roll back, deploy the prior selection or detach the Platform Driver.
Verify that publication has stopped. Handle retained files according to
the application and workspace retention policy.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-21 14:39 PST — Record the deployment checks, large audit selections and live failure and retirement checks. (347b4bbbc)

- 2026-12-21 12:32 PST — Record deployment checks and verification results for inline Gateway extensions. (26d5b638d)

- 2026-12-21 11:56 PST — Define module lookup and staging, verify node binding and registry state, and use a temporary test file. (644491437)

- 2026-12-21 11:38 PST — Pin modules from the operator's manifest and verify the destination set by the extension. (3834be6d6)

- 2026-12-21 10:58 PST — Plan inline-only loading and verify file delivery through the reference extension. (260be6985)

- 2026-12-21 10:37 PST — Plan acknowledged write deduplication and verify reconnect and Stop behavior. (41357bc8b)

- 2026-12-21 10:29 PST — Define extension capability requests and Gateway adapter authority. (28e13dc88)

- 2026-12-21 09:54 PST — Plan generic file delivery through the existing Harness node. (0fb6b3731)

- 2026-12-17 17:24 PST — Plan Gateway loading, paired delivery and separate Kerberos qualification. (4d2abd2f9)
