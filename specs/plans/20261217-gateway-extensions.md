---
rfc: ../rfcs/20261217-gateway-extensions.md
---

# Deliver Gateway extensions and Harness files

- **ID** RFC-20261217-gateway-extensions
- **Delivery status** Planned
- **Source baseline** [OCE 0fb6b3731](https://github.com/openclaw/openclaw-enterprise/commit/0fb6b373190798684ee404ee114b565d235d9e66) and [pinned OpenClaw](../../deploy/runtime/openclaw-source.json)
- **Authority** [Proposed design](../rfcs/20261217-gateway-extensions.md#proposal)

## Outcome and scope

An Installation operator can deploy an approved Gateway extension from
inline source or a local module. An optional grant lets it write a binary
file to an approved workspace path on the Agent's dedicated Harness.
Follow the [RFC transfer contract](../rfcs/20261217-gateway-extensions.md#write-a-file-through-the-paired-node).

## Requirements and design

| Requirement                                                  | Owner                                              | Proof |
| ------------------------------------------------------------ | -------------------------------------------------- | ----- |
| Load either source form and verify its digest                | Platform registration and Kubernetes Compute       | AC-1  |
| Check approvals before handoff and enforce authorized writes | OCC admission, Worker preflight, and File Transfer | AC-2  |
| Deliver bytes on native Kubernetes and OpenShell             | Gateway adapter and existing paired Harness node   | AC-3  |
| Resume after reconnect and stop publication on unload        | Gateway adapter and existing node enrollment       | AC-4  |

## Implementation

### 1. Load trusted modules on the Gateway

**Deliverable** A Gateway-only service works independently of file delivery.

1. Extend only the Gateway portion of the
   [Platform schema](../../packages/contracts/src/drivers/platform/index.ts).
   Keep the shared container fields unchanged. Separate YAML input
   (`id`, optional `requires`, and exactly one of `inline` or `file`) from
   the normalized manifest (`id`, `sha256`, and the matched `harnessFile`).
   Accept `harnessFile.write` in `requires`. Reject unknown or duplicate
   capabilities.
   The [loader](../../apps/controller/src/drivers/platform/manifest.ts) accepts
   a single basename with a `.mjs` suffix. Read the same verified descriptor
   used for ownership, regular-file and mode checks. Permit Kubernetes atomic
   volume links only when confined to the operator mount. Reject group or
   world writes, malformed UTF-8, NUL and known inline credentials in either
   form. Bound the manifest plus referenced bytes to 256 KiB per registration.
2. Match [Installation policy](../../apps/controller/src/drivers/platform/gateway-policy.ts)
   by registration and extension ID. Hash the decoded module bytes without
   trimming. Reject duplicates and missing or changed approvals. Require a
   matching `harnessFile` grant when requested and keep the path only in
   Installation policy. An unused grant leaves the helper unavailable.
   Keep source bytes in the local registration. [OCC](../../packages/occ/src/agent-deployment-admission.ts)
   freezes the normalized manifest for both deployment paths. The
   [Worker](../../apps/controller/src/worker.ts) resolves code by the frozen
   digest. Never substitute the current file for a missing pinned version.
3. Extend [Kubernetes Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts)
   to build an immutable, revision-owned plugin directory per ID. Keep the
   module outside any retained path and mount only in the Gateway. Reject
   combined size overflow before handoff. Generate `openclaw.plugin.json`
   with a reserved, collision-checked ID, startup activation and empty object
   config schema. Verify the file digest before the generated `index.mjs`
   imports it. Support the [default registration function](https://github.com/openclaw/openclaw/blob/bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca/src/plugins/module-export.ts#L15-L37).
4. Compose `plugins.load.paths`, `plugins.entries` and any restrictive
   `plugins.allow` once, including audit, MCP and file-transfer plugins.
   Preserve the meaning of an empty allowlist. Reject normalized name,
   deny, disabled-entry and directory conflicts at preflight and launch.
   In the [launcher](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts)
   check the loaded ID, origin and current registry generation after spawn.
   Detect service startup failures. A registry entry alone cannot demonstrate
   service health. Report the revision, registration, module ID, approved
   source digest and outcome through the Platform audit path.

### 2. Write through the existing Harness node

**Deliverable** A Gateway extension can write and update a synthetic binary
file on native Kubernetes and OpenShell.

1. Validate `harnessFile.path` as a workspace-relative file path when
   loading Installation policy. Freeze it with the approved descriptor.
   During preflight, check the existing workspace and File Transfer
   configuration. Use normal deployment admission.
2. Bind `provideFile` to the approved extension instance in the generated
   Gateway entry point after admission matches its request and grant.
   Accept one reader per grant. Run one read and write
   at a time. Start after pairing, run on reconnect and every five seconds,
   and stop on unload. Treat `null` as a skipped write. Retry reader and
   transport errors on a later poll. Report stable failure codes and omit
   payloads and source bytes from logs.
3. Open a local backend operator session from the Gateway adapter using
   the per-Agent Gateway password. Request only `operator.write` and check
   the scope on the authenticated connection. Prove one authorized binary
   write on each Harness topology before implementing recurring delivery.
   Report a failure without writing if the session lacks the scope.
   Keep the credentials and connection within the adapter interface.
4. Resolve the current revision and authenticated workspace node through
   [existing enrollment](../../apps/controller/src/gateway/node-enrollment-client.ts).
   Resolve the fixed grant path under its workspace. Dispatch `node.invoke`
   for `file.write` with the adapter's session. Apply the existing command
   and [File Transfer policy](https://github.com/openclaw/openclaw/blob/8ed97a8df5fed1fa52fe6684302fe71728d0d2fe/extensions/file-transfer/src/shared/node-invoke-policy.ts#L267-L351),
   size limits, and acknowledgement. Attribute the result to the Agent
   revision, registration, and extension. The module supplies only bytes.
5. Use the same command on both Harness topologies. For OpenShell, use the
   [existing runtime provider and node route](../../docs/reference/drivers/openshell-sandbox/harness-providers.md#dedicated-runtime-providers).
   Leave the Harness launcher and Sandbox contract as they are. Verify the
   current revision and authenticated node again before each write. Discard
   results from a replaced extension or connection.

## Updates and recovery

After a successful write, workspace retention and permissions apply to the
destination. The existing write can replace bytes in place. Applications
coordinate with their readers and own file expiry and deletion.
A disconnected or superseded node cannot accept a new write from the adapter.
Resume only after current enrollment is valid. Stop and detach end the
extension's publication, and existing workspace retention determines what
happens to the last file.

## Verification

Use the [RFC acceptance criteria](../rfcs/20261217-gateway-extensions.md#acceptance-criteria).
Record safe IDs, status and timing. Omit payloads and source bytes from evidence.

| Criteria | Checks to run                                                                                                                                                                                                                                                                                                                                              | Result  |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| AC-1     | Deploy both source forms. Verify the loaded digest and observe the service on the selected Gateway. Check an unselected Agent and the Harness for absence of the extension.                                                                                                                                                                                | Planned |
| AC-2     | Extend [conformance coverage](../../tests/conformance/platform-driver.test.ts) for source exclusivity, path validation and policy. Check missing and unused grants. Confirm preflight leaves the serving revision intact. Verify a read-only session cannot write. Exercise denied paths, stale revisions, and a disconnected node.                        | Planned |
| AC-3     | Use the real [native](../../tests/integration/platform-driver-real.test.ts) and [OpenShell](../../tests/integration/openshell-withdrawal-real.test.ts) lanes. Verify the authenticated adapter scope and compare the initial and updated binary files byte for byte without redeploying. Omit `development` on an otherwise eligible OpenShell deployment. | Planned |
| AC-4     | Disconnect and reconnect the same Harness. Confirm that delivery resumes only on the authenticated current node. Stop or detach and confirm publication stops and workspace retention applies.                                                                                                                                                             | Planned |

**Separate Kerberos qualification.** Use a disposable realm, the intended
broker and a local client. Verify the issued service tickets work through
renewal and expiry. Check the client's behavior during updates and confirm
the keytab and broker token remain in the sidecar.

## Rollout and rollback

Enable one approved Gateway-only module, then qualify file delivery on
native Kubernetes and OpenShell. Update the
[Platform reference](../../docs/reference/drivers/platform.md) with the
verified setup and File Transfer policy requirements.

To roll back, deploy the prior selection or detach the Platform Driver.
Verify that publication has stopped. Handle retained files according to
the application and workspace retention policy.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-21 10:29 PST — Define extension capability requests and Gateway adapter authority. (28e13dc88)

- 2026-12-21 09:54 PST — Plan generic file delivery through the existing Harness node. (0fb6b3731)

- 2026-12-17 17:24 PST — Plan Gateway loading, paired delivery and separate Kerberos qualification. (4d2abd2f9)
