# Upgrade a split-layout Installation

Single-cluster Installations from the 2026-09-28 release store each Namespace's
Gateways, Gateway state and canonical Secrets in an `oce-gateways-<hash>`
namespace. The current controller refuses this layout. Use
[split-layout installations](../../reference/drivers/kubernetes-compute.md#existing-split-layout-installations)
to identify it. Move tenants to the shared layout before the
[control-plane upgrade](production-upgrade.md#upgrade-the-control-plane).

Plan adoption for all split-layout tenants. Resolve refusals and rerun the plan.
If any remain, stop before adopting a subset. Choose export and re-create only
if you accept deletion and the recovery limits for every Namespace visible to
the old API credentials. If any must remain, stop and agree on recovery with
Operations.

## Adopt in place

Each `oce-gateways-<hash>` becomes its tenant's namespace. The OpenClaw Control
Plane (OCC) database stays unchanged. IDs, Namespace names, versions, Secrets,
service-account credentials, chat history and Harness workspaces remain. Adoption
moves the old namespace's workspace and embedded Gateway claims into the tenant
namespace by PersistentVolume rebind, and copies its Agent Secrets.

In a three-tenant test, moves took about 20 seconds, API restart another 20,
and each helper release stopped the API for about 20. `apply` waits five minutes
plus the longest old Pod termination grace period for claims to release. Stop
unready Agents before adoption. Dedicated Gateways serve until redeployment.
Harnesses and embedded Gateways are down from `apply` until redeployment.

Use a target-release checkout, Node.js `>=24.22.1 <26 || >=26.12.1` (the
`package.json` `engines.node` range), and cluster-admin `kubectl` access.
Select the same cluster with `--context` or `--kubeconfig`. Set `--occ-namespace`
for `apply`, `revert` and `finalize` if OCC is outside `openclaw-system`.

1. Create a private output directory and run the read-only plan command.

   ```bash
   node scripts/split-layout-adopt.ts plan --out /secure/occ/adopt-plan.json
   ```

   The plan lists claims, Secrets, routes and running Agents. The command exits
   with `2` if it finds `existingNamespace`, foreign objects in the old namespace,
   a target name collision or a missing [tenant RoleBinding](production-agents.md#grant-tenant-rolebindings)
   in `oce-gateways-*`. Grant missing bindings there. Move or delete foreign objects.
   Use `--drop-resource <resource>` only for kinds you accept losing at
   `finalize`. Use `--namespace-id` only for inspection. Check the journal if
   the plan reports prior adoption. Codex OAuth sign-ins bind to the old claim.
   The plan refuses affected Agents without `--accept-oauth-reconnect`. Step 5
   deployment then fails until reconnection, which clears the Agent's Codex
   home and earlier sessions. Export and re-create also loses those sessions.

2. Back up every volume listed in the plan with the snapshot or backup tool
   supported by your storage provider. The adoption script does not make these
   backups. Verify them before moving claims.
3. Use a private `0700` archive and repeat accepted `--accept-oauth-reconnect`
   and `--drop-resource` options. Adoption stops the API and worker, scales down
   old tenant deployments, moves resources, and restarts only the old API for
   the upgrade helper.

   ```bash
   node scripts/split-layout-adopt.ts apply --archive /secure/occ/adopt --yes
   ```

   Progress journals remain on `oce-gateways-*`. On failure or interruption,
   stop and reconcile journals and live state with Operations before retry,
   revert or upgrade.

   **Only if you need to undo a completed adoption**, run `revert` with the
   same archive before starting the new release. Both deployments must still
   use the images recorded by `apply`.

   ```bash
   node scripts/split-layout-adopt.ts revert --archive /secure/occ/adopt --yes
   ```

   Keep the archive for its old routes. `--namespace-id` selects tenants for
   revert. While journals remain, revert starts only the old API. Removing the
   last journal restores both recorded replica counts. Verify the old layout and
   both deployments before resuming operations.

   Verify the old API is serving requests. Use it only for the upgrade helper. Adopted-tenant Secret, Configuration and Gateway requests fail with
   ownership errors until the new release starts. Agent deploys await the new worker.

4. After `apply` succeeds for every split-layout tenant,
   [upgrade the control plane](production-upgrade.md#upgrade-the-control-plane)
   and the runtime as usual.
5. Deploy and check any Agent listed as running by `apply` that is still stopped
   (`occ agent deploy <id>`). A 2026-09-28 Gateway's first start takes about 15
   seconds longer to migrate its agent database.
6. Delete the old namespaces. After deletion, `revert` cannot restore them.

   ```bash
   node scripts/split-layout-adopt.ts finalize --yes
   ```

   `finalize` refuses while either deployment still uses an image recorded by
   `apply`. Before deleting an old namespace, it checks for remaining claims,
   unexpected resources and moved claims that are not bound.

## Export and re-create

`discard` targets every bundled tenant and can stop partway through. Use `--skip`
only with import. Some versions accept `--skip` on `discard` without warning
and still target the Namespace you named.
Stop if any Namespace visible to the old API credentials must remain.

Revert completed adoption for all affected tenants before export. If `apply`
or `revert` failed, was interrupted or is uncertain, stop and reconcile with
Operations first. Verify the old layout and check that the old API and worker are ready.
`discard`
needs the worker to delete Agents.

Re-created resources have new IDs. Choose new Namespace names because deleted
names remain reserved. Import restores Secrets (with supplied values), Agent-used
Configurations, Presets, credential sources, Roles, access bindings, service
accounts without issued credentials, and Agents. Unless you specify `--no-deploy`, import attempts deployment when
the saved desired state is `running` and the map does not record a previous
deployment. Check actual readiness separately. Each retained workspace needs a verified
backup. Recover the following separately.

- chat history and other Gateway state (the copy keeps the transcripts for
  reference. Loading them into the new Gateway is untested).
- Agent revision history and bindings to old versions.
- group, Installation-wide and resource-less bindings (re-create them by hand).
- issued service-account credentials and Agent runtime credentials.
- the old IDs and Namespace names, so update anything outside OCE that uses them.

Accounts, Installation service keys and the audit history stay in the database.

Check for direct ServiceAccount PAT bindings before discard. Plan to
[restore those Namespaces manually](#restore-agents-with-legacy-serviceaccount-pats).

On a 2026-09-28 Installation with three Namespaces and three Agents, commands took
about two minutes plus two image releases of about 35 seconds each. Use the
target checkout and Node.js range above. Configure old-release administrator
`occ` with `OCC_URL`, `OCC_SERVICE_KEY_FILE`, and `OCC_CA_BUNDLE` for a
custom CA. Point `kubectl` at that Installation's cluster. Keep output private
because it contains Configurations, workspace files, transcripts and Secret values.

Pause user, automation and Agent writes to affected Configurations, workspaces,
Gateway state and other tenant resources. Drain queued and in-flight writes.
Keep source writers idle through discard. Pause user and automation writes to
the replacement tenants until you verify the restore. Keep the old API and worker ready,
retain Kubernetes, Pod and storage access, and record Agent run states before
stopping them.

1. Export every visible Namespace to a new file.

   ```bash
   node scripts/split-layout-tenants.ts export --out /secure/occ/tenants.json
   ```

   Invalid tenant inventory or missing required restoration fields stop export
   before it writes a bundle. Repair the API response and rerun. A malformed
   workspace file response can instead leave a bundle with that file marked
   unread, even after HTTP 200. Check `unreadWorkspaceFiles` for every Agent.
   Match the Namespace names and IDs in the bundle to the intended deletions.
   Export requests `AGENTS.md`, `SOUL.md`, `IDENTITY.md` and `USER.md` for each
   Agent. Check [workspace routing](workspace-routing.md) and whether the Agent
   is running if a read fails. Even all four files cover only part of the workspace.

2. For each bundled OCC Namespace and Agent ID, verify Installation, Kubernetes
   context and namespace, workspace directory and volume from deployment and
   storage records. Labels do not prove ownership. Stop on missing, duplicate or
   mismatched identities. With writers idle, back up **each Agent's workspace
   volume**, including stopped dedicated and embedded Agents, using supported
   storage tooling. Record source-to-backup mappings. Use new operator-only
   locations (`0700` directories, `0600` files) outside discard targets. Never
   overwrite copies.

   Capture needed data outside the workspace volume separately. For Pod copies,
   verify ownership, UID, role, container and mount. Bind capture to that
   resource or use scoped storage backup. All paths below are relative to `/home/node`.

   | Role                        | Data paths                                                                                            |
   | --------------------------- | ----------------------------------------------------------------------------------------------------- |
   | Dedicated Harness (`agent`) | `workspace`, `.codex/generated_images`                                                                |
   | Gateway (`gateway`)         | `.openclaw/state`, `.openclaw/agents/main/agent`, `.openclaw/media`, `.openclaw/agents/main/sessions` |

   Exclude `codex-home` and `.oce-workspace-setup.*` from Pod copies. Gateway
   copies omit embedded workspaces. Surface listing, backup and capture failures
   to the operator. Stop on failure or uncertainty. Treat partial output as
   untrusted. Keep it private and exclude it from all restore inputs.

3. Write the Secret values to a `0600` file such as
   `/secure/occ/tenant-secrets.json`, keyed by the old Namespace name, then
   Secret name, as in `{"team-a": {"model-key": "..."}}`. List the names with
   `jq '.namespaces[] | {name, secrets: [.secrets[].name]}' /secure/occ/tenants.json`.
4. Confirm writers remain idle and bundled Namespace names and IDs still match
   intended deletions. If writes resumed before the first `discard`,
   pause them and repeat export, backup, capture and verification. `discard`
   refuses ambiguous source IDs and Namespaces with new Agents or Secrets
   absent from the bundle.

   Before the first `discard`, ask Operations to compare the Configuration IDs
   in `occ.configurations` with the exported IDs for each bundled Namespace ID.
   Export skips Configurations that no Agent references. An omitted Configuration
   can block Namespace deletion after other resources are gone. If the lists
   differ or you cannot verify them, stop. Preserve omitted Configurations
   privately and agree on a plan with their owners and Operations.

   For **each bundled Agent**, restore its workspace backup to an identified
   isolated destination. Completely inventory the idle source and restore,
   including hidden and nested entries. Compare relative paths and types in both
   directions. Stop on missing or extra entries. For every matching entry, compare
   file contents, symbolic-link targets, ownership, permission modes, executable
   bits and other required metadata. Stop on mismatch or uncertainty. Apply the same complete,
   bidirectional comparison to each selected separate capture, including required
   dedicated Harness `.codex/generated_images` and Gateway data. Compare each
   idle source directly with its copy. Stop on any discrepancy or uncertainty.
   Keep deliberate exclusions and unneeded optional data outside the comparison. Plan each Namespace and
   Agent's re-creation, including manual recovery. Stop unless you can provision
   and restore every destination volume before its replacement Agent runs.
   Command success and four exported files do not prove completeness.

   Recover unread workspace files and export again. Use
   `--allow-unread-workspace-files` only after verifying a separate copy for
   each affected Agent. This option cannot replace the full backup. If any identity,
   backup or isolated restore failed, is incomplete or uncertain, **stop before
   discard**. Keep the original tenants and volumes intact. Operations must
   decide the recovery plan before deletion can proceed.

   ```bash
   node scripts/split-layout-tenants.ts discard --bundle /secure/occ/tenants.json --yes &&
     kubectl get namespaces -l openclaw.dev/gateway-namespace
   ```

   If either command fails or its outcome is uncertain, do not rerun
   `discard` or upgrade. An unused Configuration can block deletion after
   earlier Namespaces are gone. A retry can stop at the first missing
   Namespace. Keep writers paused. Preserve the bundle, backups and captures.
   Before any retry, work with Operations and the Installation owner to check
   each bundled Namespace by ID and record which resources remain. Preserve
   Configurations missing from the export for their owners.

5. After `discard` succeeds and no `oce-gateways-*` namespace remains,
   [upgrade the control plane](production-upgrade.md#upgrade-the-control-plane)
   and the runtime as usual.
6. Re-create tenants under new Namespace names. Use `--no-deploy` until workspace
   verification. Import can still create resources and seed workspace files.
   Skip Namespaces that need manual recovery or that you do not want to
   restore. The command below skips `default`.

   ```bash
   node scripts/split-layout-tenants.ts import --bundle /secure/occ/tenants.json \
     --secret-values /secure/occ/tenant-secrets.json --map /secure/occ/tenant-ids.json \
     --rename team-a=team-a-2 --skip default --no-deploy
   ```

   Assign distinct target names. Before target changes or map saves, import
   refuses overlapping `--rename` targets and selected sources resolving to one
   Namespace through saved IDs or names. A skipped source reserves only its
   saved destination. Choose separate targets or skip a source. Review conflicting
   maps and imported resources before retry. Before any API request, import
   refuses malformed saved IDs, duplicate source Namespace IDs, and source IDs
   shared across resource kinds or Namespaces, including skipped sources. Its
   flat map cannot separate collisions. Preserve the export, restore colliding
   resources manually, and never edit bundle IDs.

   Import creates Namespaces and exits `3` while they are `provisioning`.
   [Grant tenant RoleBindings](production-agents.md#grant-tenant-rolebindings)
   for each Namespace and rerun the command. The map records source and destination IDs as import
   proceeds. Reconcile any write with an unexpected response status, identity or
   success/error envelope before resuming. The write may have committed.
   If OCC redirects the request, correct `OCC_URL` and reconcile before retrying. Recover failed
   or deleting Namespaces through their lifecycle. Exit `4` can indicate failed deployments, unrestored access bindings or both.
   With `--no-deploy`, missing bindings alone can cause exit `4`. Import reports
   unsupported kinds even after manual restoration. It checks live bindings for
   supported entries only when their IDs are absent from the map. An entry in the
   map does not prove access still exists. Import also logs and skips bindings
   to old Agent revisions. Verify actual access even on exit `0`.

   Import remaps direct ServiceAccount references only in newly created Presets.
   Review unchanged mapped Presets before reuse. See the
   [tenant restore flow](../../flows/tenant-restore.md).

7. Match old and replacement Namespace and Agent IDs. Record both pairs
   separately for manual recovery. Verify Agent membership and, from deployment
   and storage records, Installation, Kubernetes context and namespace, workspace
   directory and destination volume. Provision and verify missing volumes. For
   Pod restores, verify ownership, UID, role, container and mount. Bind restore
   to that resource. Stop on missing, duplicate or mismatched targets. Record
   backup-to-destination mappings.

   Stop destination writers, including imported Agents. Inventory the
   destination against the verified backup. Preserve outside the target anything
   restore could remove or overwrite, including import writes and conflicts with
   the four exported files. Record conflict dispositions and preserve documented
   ownership. Never blindly overwrite or delete paths. The four-file override
   does not authorize conflict resolution. If writers cannot stop or conflicts
   remain, stop. Operations decides recovery before restore.

   Restore mapped workspaces with the scoped procedure proven in step 4. On
   failure or uncertain effect, stop, preserve the backup, and have Operations
   reconcile the destination before retry. Before writers resume, completely
   inventory the destination, including hidden and nested entries. Compare with
   the verified backup in both directions, accounting separately for explicitly
   retained destination-owned paths. Stop on missing or unexpected extra entries,
   type, content, link-target, ownership, permissions, executable-bit or other
   required metadata differences. Verify the normal runtime user can read and
   use the workspace. Do not resume any destination writer until all discrepancies
   have been resolved and restore verification is complete.

   Before writers resume, account for each separate capture from step 4. For
   data you must restore, verify the destination, preserve conflicts and check
   the restored data against the capture as for workspaces. Stop if you cannot
   verify a required restore. Record what stays in the backup for reference,
   including transcripts. Loading old transcripts into a new Gateway is untested.

8. Restore required access and issue missing credentials after verification.
   Return Agents to recorded run states using new IDs. Check `occ agent list`
   and rollout readiness before resuming user and automation writes.

### Restore Agents with legacy ServiceAccount PATs

The current controller rejects Agents with direct ServiceAccount PAT bindings.
Import exits `1` even with `--no-deploy`. Use `--skip OLD_NAME` on import and
restore each affected Namespace from the preserved export. If import stopped,
check its map and reuse created resources.

In the target Namespace, [issue a fresh ServiceAccount PAT](../../reference/service-accounts.md#account-and-credential-lifecycle).
Use the returned `data.credentialSourceId` as the model Source when you
[create the Dedicated Codex Agent through the API](deploy-first-agent.md#2-create-the-configuration-and-agent).
Follow the guide to grant Source access. Record both new IDs for step 7.
Defer deployment until step 8. Remove direct ServiceAccount selections from any
imported Presets you plan to reuse.
