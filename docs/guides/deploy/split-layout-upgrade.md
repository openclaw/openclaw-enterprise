# Upgrade a split-layout Installation

The 2026-09-28 release put each Namespace's Gateways and state in a separate
`oce-gateways-<hash>` namespace. [Check the layout](../../reference/drivers/kubernetes-compute.md#existing-split-layout-installations)
before you upgrade. The current controller requires the shared layout.

Choose the procedure that your installed release supports.

- **Keep the tenant and its data.** Adopt the layout using a release that supports
  your database and both layouts. Adoption moves Kubernetes resources. It leaves
  OCC records and credential bindings unchanged. Complete adoption before
  replacing old Namespace Secrets through a release that can still delete them.
- **Re-create the tenant.** Use the [tenant helper](#export-and-re-create) only
  when both controllers have retired Namespace Secrets. For an older controller,
  adopt in place or export with the matching historical checkout. Save your
  workspace files and plan a manual restore before you delete anything. The
  current helper cannot read the old bundle or convert Namespace Secrets.

Before either procedure, settle any [immutable Box startup Secret recovery](production-installation-changes.md).
Keep the worker stopped if abandoning an API-only bind. Do not start discard
while the worker must stay stopped.

## Adopt in place

Adoption keeps OCC records, IDs, credentials, chats and workspaces. Each
`oce-gateways-<hash>` namespace becomes its tenant's namespace. The helper
rebinds workspace and embedded Gateway volumes there and copies Agent Secrets.

Use the compatible checkout's Node.js version (`engines.node`) and the same
approved administrator `kubectl` context throughout. If OCC runs outside
`openclaw-system`, pass `--occ-namespace` with its name. Protect plans and
archives in private, encrypted storage (`0700` directories).

Record the approved Namespace IDs. The examples use two. Set `NS_A` and
`NS_B` to those distinct IDs. Adapt all four commands together. Repeat
`--namespace-id` once per approved ID on every plan, apply, revert and
finalize, including retries. The plan file does not constrain later commands.
Without a filter, revert and finalize select every journal. The filter never limits
discard. OCC downtime affects the whole Installation.

Stop unready Agents first. Dedicated Gateways can keep serving. Harnesses
and embedded Gateways stop until redeployment. Allow five minutes plus the
longest Pod termination grace period for claim release.

1. Plan without changing the cluster.

   ```bash
   node scripts/split-layout-adopt.ts plan \
     --namespace-id "${NS_A:?}" --namespace-id "${NS_B:?}" --out /secure/occ/adopt-plan.json
   ```

   Match every ID against planned or journaled tenants. Inspect existing
   journals even if the plan reports adoption. Review claims, Secrets, routes
   and running Agents. Exit `2` reports refusals such as `existingNamespace`,
   foreign objects, name collisions or missing
   [tenant RoleBindings](production-agents.md#grant-tenant-rolebindings).
   Grant required bindings in `oce-gateways-*`. Move foreign objects or
   approve losing the entire resource kind at finalization before using
   `--drop-resource <resource>`.

   A moved claim has a new UID. For affected Codex OAuth Agents, obtain
   approval for a fresh sign-in and loss of the previous Codex home and
   sessions before adding
   `--accept-oauth-reconnect` to both `plan` and `apply`. Reconnect before
   redeploying.

2. Follow the [upgrade checklist](upgrade-checklist.md#record-the-starting-state).
   Drain writes. Back up all volumes, including those listed. Save each tenant's route
   definitions separately. Keep the workspace setup marker for the same Agent.
   Verify every backup. Resolve refusals and repeat the complete plan before
   adopting. Repeat any approved `--drop-resource` options on `apply`.
3. For the first apply, use a fresh archive. The helper stops the API, worker
   and old tenant workloads, moves resources and restarts only the old API.

   ```bash
   node scripts/split-layout-adopt.ts apply \
     --namespace-id "${NS_A:?}" --namespace-id "${NS_B:?}" --archive /secure/occ/adopt --yes
   ```

   After any failure or interruption, stop. Reconcile journals, live resources,
   writer replicas and archived routes with Operations before continuing.
   Resume `applying` with `apply` and `reverting` with `revert`. Use the
   **original archive at its recorded absolute path** for both. Keep the
   same IDs and approvals. Stop on discrepancies.

   Verify each journal says `applied`. Use the old API only for the upgrade
   helper. Adopted tenants' Secret, Configuration and Gateway requests fail
   ownership checks. Deployments await the new worker.

   **To undo a completed adoption before upgrading**, match every selected ID
   to its journal. Check both controller images against the recorded images
   and the archived routes against saved definitions. Stop on any mismatch.

   ```bash
   node scripts/split-layout-adopt.ts revert \
     --namespace-id "${NS_A:?}" --namespace-id "${NS_B:?}" --archive /secure/occ/adopt --yes
   ```

   Check every restored route, claim, workload and reclaim policy. Unmatched
   IDs can succeed without changes. While journals remain, the worker stays
   stopped. Reverting the last journal restores recorded replica counts.
   Verify both deployments before resuming service. Keep the archive.

4. [Upgrade the control plane](production-upgrade.md#upgrade-the-control-plane)
   only after verifying adoption of **every** split-layout tenant.
   Verify required hooks, migrations and authenticated API recovery before
   upgrading runtimes.
5. Reconcile [uncertain deployments](production-upgrade-recovery.md#resume-an-unfinished-prepared-upgrade)
   before retrying. Verify a failed revision's journal entry and obtain
   replacement approval. The `apply` summary includes **all** journals.
   Match previously running Agents to approved records before deploying
   those still stopped (`occ agent deploy <id>`). Add `--development` if
   required. Verify startup, database migration and access.
6. Verify each old namespace and obtain approval for irreversible deletion.

   ```bash
   node scripts/split-layout-adopt.ts finalize \
     --namespace-id "${NS_A:?}" --namespace-id "${NS_B:?}" --yes
   ```

   The helper checks controller images, remaining claims, unexpected resources
   and moved claim bindings. It can delete some namespaces before failing.
   Confirm each deletion and journal removal. Keep backups.

## Export and re-create

**Discard targets every bundled tenant.** Even with `--skip`, discard can
delete the named Namespace. Use that flag only on import.
Stop if any exported Namespace must survive. Revert prior adoptions
with Operations and verify the original layout, API and worker before export.
Both controllers must have retired Namespace Secrets. The helper
exports a `v2` bundle with metadata for ready static Credential Sources. Supply
each value again from your own records. OCC does not export stored values.
If a tenant has other Sources, or owns a Client or Connection Template, use
adoption or plan a manual restore. Installation-wide Clients and Templates stay
in place.

Each restored Namespace gets a new name and ID. The helper restores Sources,
Configurations used by Agents, Presets, Roles, access bindings, service accounts
and Agents. Keep Agents stopped until you verify their data.

You must account for the following losses before you discard a tenant.

- chat history and Gateway state (keep transcripts offline for reference).
- Agent revision history and bindings to old versions.
- group, Installation-wide and resource-less bindings (re-create them by hand).
- issued service-account credentials and Agent runtime credentials.
- the old IDs and Namespace names, so update anything outside OCE that uses them.

Accounts, Installation service keys and the audit history stay in the database.

Before you discard a Namespace, check for issued ServiceAccount credentials.
Deleting an account revokes its token. Plan to
[restore those Namespaces manually](#restore-agents-with-legacy-serviceaccount-pats).

Run the helper against the old controller for export and discard. Switch to
the new controller for import. Use administrator access
(`OCC_URL`, `OCC_SERVICE_KEY_FILE`, `OCC_CA_BUNDLE`) and `kubectl` access to the
cluster. Encrypt and restrict access to all copies and inputs. They contain Configurations,
workspace files, transcripts or credentials.

Before maintenance, rehearse [backup and recovery](upgrade-checklist.md#record-the-starting-state)
in isolation with production traffic blocked. Record desired and actual Agent
states. Preserve pending [workspace inputs](../../reference/agents/workspace-files.md#initial-contents-at-creation)
from the original submissions. Export cannot recover undeployed edits.
Check pending setups and provisioning requests against candidate defaults.
Stop if you cannot recover required inputs.

Pause user, automation and Agent writes. Drain queued and in-flight work
before export. Keep Configurations, tenant data and volumes idle through
discard. Retain the old API, worker and storage access for recovery and deletion.
Keep replacement tenants closed to users and automation until verified.

1. Export all visible Namespaces to a fresh private file. Verify every Namespace
   and Agent ID and check each Agent's `unreadWorkspaceFiles`.

   ```bash
   node scripts/split-layout-tenants.ts export --out /secure/occ/tenants.json
   ```

   Invalid tenant inventory, missing required restoration fields or unreadable
   saved Agent settings stop export before it writes a bundle. Correct the API
   response and rerun export. A malformed workspace-file response, even HTTP
   200, can instead leave a bundle with the file marked unread. Check
   `unreadWorkspaceFiles` for every Agent and recover missing files before
   approving deletion.

   Export reads `AGENTS.md`, `SOUL.md`, `IDENTITY.md` and `USER.md` only where
   [workspace routing](workspace-routing.md) is configured and the Agent runs.
   These files cannot replace a backup.

2. For every bundled Agent, including stopped dedicated and embedded Agents,
   match the Installation, cluster, Namespace and Agent IDs to actual mounts,
   claim UIDs, volumes and reclaim policies. Verify the deployed image's
   [Gateway and Harness storage](../../reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage).
   Inventory Gateway and Harness storage separately. Back up complete volumes,
   including the workspace, Agent directory, node identity, paired state and
   client databases, worktrees, worktree sources, Skill Library and media.
   Include Gateway sessions, dedicated Harness sessions and generated images.
   Preserve database bindings and setup markers.
   Capture PostgreSQL and Configuration storage consistently with those volumes.
   Use private storage outside the deletion targets. Record each backup
   version or digest and preserve the originals. Reject partial or uncertain
   copies. Keep diagnostics private. For streams, require producer success and
   matching byte counts and SHA-256 digests at both ends.

   Restore each backup to a fresh isolated destination. Verify the exact backup
   used. For every volume and separate capture, compare the entire idle
   source and restore in both directions, including hidden and nested paths,
   types, contents, link targets, ownership, modes and executable bits.
   Stop on missing or extra entries,
   differences or uncertainty. Verify runtime-user access. Rehearse the
   new-ID restore in step 7 separately. Stop unless you can prepare each
   destination and verify its storage allocation before its Agent runs.

3. List the values you must supply. Before deleting any tenant, put every value
   in a `0600` file such as `/secure/occ/source-values.json`. Use the old Namespace
   name and Source name as keys, for example `{"team-a": {"model-key": "..."}}`.

   ```bash
   jq '.namespaces[] | {name, sources: [.credentialSources[].name]}' /secure/occ/tenants.json
   ```

4. Have Operations compare each Namespace's `occ.configurations` IDs with
   the bundle. Export omits Configurations no Agent references. They can
   block deletion after Agents are gone. Preserve them separately and agree
   on deletion and recovery with their owners before proceeding.

   Obtain approval for the entire deletion list and recovery plan from
   Operations and the tenant owners.
   Discard rejects ambiguous IDs and new Agents or Sources but cannot detect
   later edits. If writes resumed, repeat export, backup and verification.
   For unread files, recover and repeat steps 1–3 or add
   `--allow-unread-workspace-files` only after verifying a separate copy
   for each affected Agent. Stop before discard if any backup, restore,
   identity or approval remains uncertain.

   ```bash
   node scripts/split-layout-tenants.ts discard --bundle /secure/occ/tenants.json --yes
   ```

   Discard can stop partway through. On failure or uncertainty, keep writes
   paused. Preserve backups and the bundle. Reconcile each ID and remaining
   resource with Operations before retrying. Confirm deletion in OCC and
   [check the cluster layout](../../reference/drivers/kubernetes-compute/split-layout-installations.md)
   before upgrading.

5. [Upgrade the control plane](production-upgrade.md#upgrade-the-control-plane)
   and runtime. Verify required hooks, migrations and sign-in before import.
6. Import under new Namespace names. Use `--skip OLD_NAME` for manual recovery.

   ```bash
   node scripts/split-layout-tenants.ts import --bundle /secure/occ/tenants.json \
     --source-values /secure/occ/source-values.json --map /secure/occ/tenant-ids.json \
     --rename team-a=team-a-2 --no-deploy
   ```

   Import checks the destination controller on each run, including when you
   resume. It uses the permissions of a readable Namespace to check that the
   controller has retired Namespace Secrets. If none is visible, import creates
   the first requested Namespace to run the check. A failed check can leave that
   Namespace empty. Import stops before it saves the ID map or copies tenant data.

   Assign distinct target names. Before changing targets or saving the map,
   import refuses overlapping `--rename` targets and sources resolving to one
   Namespace through saved IDs or names. Skipped sources reserve only saved
   destinations. Review conflicts and imported resources before retrying.
   Before any API request, import rejects malformed saved IDs, duplicate
   source Namespace IDs and IDs shared across resource kinds or Namespaces,
   including skipped sources. The flat map cannot separate collisions.
   Preserve the export and restore colliding resources manually. Never edit
   bundle IDs.

   Keep `--no-deploy` on every run. Verify reused Agents and saved mappings.
   Import can reuse a matching name without reapplying the initial files.

   Import creates the Namespaces and exits `3` while they are `provisioning`.
   [Grant tenant RoleBindings](production-agents.md#grant-tenant-rolebindings)
   for each one, then run the same command again. Check saved IDs against
   live resources. If a Source already exists without a saved mapping, the importer
   stops. Verify the exact Source you enrolled and record its new ID under the
   original ID in the map's `ids` object before retrying. A matching name alone
   cannot establish which value the Source holds.

   If a write's response has an unexpected status, resource identity,
   or success/error envelope, reconcile it before resuming. The write may
   have committed. Correct `OCC_URL` after a redirect. Recover failed or deleting
   Namespaces before retrying. Exit `4` reports failed deployments or access
   bindings. Even with `--no-deploy`, unsupported bindings can cause exit `4`
   after manual restoration. Verify actual access on exit `0` too. Import
   logs and skips bindings to old Agent revisions.

   The importer remaps direct ServiceAccount references in Presets it creates.
   It leaves existing mapped Presets unchanged. Review those references before
   reuse. See the [tenant restore flow](../../flows/tenant-restore.md).

7. Match old and new Namespace and Agent IDs using the map or manual records.
   Verify destination ownership, allocated claims and mounts as in step 2.
   Stop on missing or ambiguous matches. Record each backup and destination pair.
   Keep writers stopped. Save destination changes separately before restoring.

   **For a new Agent only**, prepare a separate copy of the workspace data.
   Remove the old workspace root's `.oce-workspace-setup.json` from that copy,
   even for a whole-volume backup. Keep any existing destination marker. Setup
   checks identity even when contents match. Preserve the original marker
   for same-ID restarts. Keep old Gateway databases, credentials and device
   identities offline. Do not attach the old volume to the new Agent.

   Compare user edits with the initial files staged when import creates an Agent.
   Stop on conflicts or an uncertain prior setup. Preserve both versions and
   agree on recovery with the owner and Operations before setup. Never
   overwrite edits to force setup.
   Restore only approved data. Repeat step 2's comparison against the reviewed
   copy, accounting for destination-owned paths. Verify every separate restore.
   Keep writers stopped and reconcile uncertain results before retrying.

8. Reissue credentials, verify access and return Agents to their recorded
   states. Automatic deployment leaves [development mode](../../reference/agents/deployment.md#development-mode)
   off. Review each Agent before using `occ agent deploy NEW_ID --development`.
   Check rollout readiness, workspace edits, sign-in and required plugin
   approvals before reopening traffic.

### Restore Agents with legacy ServiceAccount PATs

The helper can re-create account records. It cannot reissue a token or
restore an Agent that used a direct ServiceAccount binding. With a current
bundle, use `--skip OLD_NAME` for each affected Namespace and restore it
manually. For a historical export, restore from your saved records.

In the target Namespace, [issue a fresh ServiceAccount PAT](../../reference/service-accounts.md#account-and-credential-lifecycle).
Update each binding to use the returned `data.credentialSourceId` when you
[create the Dedicated Codex Agent through the API](deploy-first-agent.md#2-create-the-configuration-and-agent).
Grant Source access and record the new IDs for step 7. Defer deployment until
step 8. Remove direct ServiceAccount selections from imported Presets before reuse.
