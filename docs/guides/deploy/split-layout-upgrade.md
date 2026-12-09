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

## Adopt in place

Each `oce-gateways-<hash>` namespace becomes its tenant's namespace. OCC's database is not changed, so IDs, Namespace names,
versions, credential records, chat history and Harness
workspaces all stay. The old namespace's workspace and embedded Gateway claims
move into it by PersistentVolume rebind, and its Agent Secrets are copied.

In a three-tenant test, the moves took about 20 seconds and the old API started
again in about 20 more; each helper release then stopped the API for about 20
seconds. `apply` also waits for the old Pods to stop, up to 5.5 minutes for a
Gateway that is not ready, so stop such Agents first. Dedicated Gateways keep
serving until they are deployed again; Harnesses and embedded Gateways are down
from `apply` until then. Run the commands from that layout upgrade checkout. Use Node.js in the range specified by `engines.node` in
`package.json` (`>=24.22.1 <26 || >=26.12.1`). Use a `kubectl` identity with
cluster-admin access. Select the cluster with `--context` or `--kubeconfig`.

1. Plan. This only reads:

   ```bash
   node scripts/split-layout-adopt.ts plan --out /secure/occ/adopt-plan.json
   ```

   It lists, per tenant, the claims, Secrets and routes to move and the Agents
   that run. It exits `2` and names the problem when a tenant can't be adopted:
   an existing namespace selected with `existingNamespace`, an object OCE did
   not create in the old namespace, a name taken in the new one, or a missing
   [tenant RoleBinding](production-agents.md#grant-tenant-rolebindings) in the
   `oce-gateways-*` namespace. Grant the bindings there, move or delete foreign
   objects (`--drop-resource <resource>`, as the refusal names it, deletes a
   kind you checked is disposable), or use the fallback below for that tenant
   (`--namespace-id` selects tenants). Codex OAuth sign-ins are bound to the
   old claim, so plan refuses those Agents unless you pass
   `--accept-oauth-reconnect`. Their deploy in step 5 then fails until someone
   connects again, and the new sign-in clears the Agent's Codex home, including
   its earlier sessions; the export fallback loses those too.

2. Back up the volumes the plan lists with your storage's snapshot or backup
   tool. The script does not back them up.
3. Adopt. This stops OCC's API and worker and the old namespace's workloads,
   moves everything, then starts the old API again for the upgrade helper. The
   worker stays stopped:

   ```bash
   node scripts/split-layout-adopt.ts apply --archive /secure/occ/adopt --yes
   ```

   It records each step on the `oce-gateways-*` namespace, so running it again
   after any failure continues. Until step 4 starts the new release,
   the following command restores the old layout and restarts OCC.

   ```bash
   node scripts/split-layout-adopt.ts revert --archive /secure/occ/adopt --yes
   ```

   With `--namespace-id`, revert restores only those tenants and
   restarts the old API; the worker stays stopped until the rest are reverted
   or the new release starts. Keep the archive directory: it holds the old
   routes. Adopt every tenant before the upgrade: once the controller runs
   other images, `apply` refuses.

   `apply` returns once the old API serves. Use it only for the upgrade
   helper: requests that touch an adopted tenant's Secrets, Configurations or
   Gateways fail with an ownership error until the new release starts, and
   Agent deploys wait for the new worker.

4. [Upgrade the control plane](production-upgrade.md#upgrade-the-control-plane)
   and the runtime as usual.
5. Deploy each Agent `apply` listed as running (`occ agent deploy <id>`) that is
   not running yet, and check it. Add `--development` if required. A Gateway from the 2026-09-28 release
   migrates its agent database at its first start, about 15 seconds longer.
6. Delete the old namespaces. After this there is no way back:

   ```bash
   node scripts/split-layout-adopt.ts finalize --yes
   ```

   It refuses while the controller still runs the images `apply` recorded,
   and while the old namespace holds anything that would be lost with it.

## Export and re-create

Use this procedure only after the controller retires Namespace Secrets. The helper
exports a `v2` bundle with metadata for ready static Credential Sources. Supply
each value again from your own records. OCC does not export stored values.
If a tenant has other Sources, or owns a Client or Connection Template, use
adoption or plan a manual restore. Installation-wide Clients and Templates stay
in place.

Each restored Namespace gets a new name and ID. The helper restores Sources,
Configurations used by Agents, Presets, Roles, access bindings, service accounts
and Agents. It can deploy the Agents that were running. You can restore their
Harness workspaces from the copies you make below.

You must account for the following losses before you discard a tenant.

- chat history and other Gateway state (the copy keeps the transcripts for
  reference; loading them into the new Gateway is untested);
- Agent revision history and bindings to old versions;
- group, Installation-wide and resource-less bindings (re-create them by hand);
- issued service-account credentials and Agent runtime credentials;
- the old IDs and Namespace names, so update anything outside OCE that uses them.

Accounts, Installation service keys and the audit history stay in the database.

Before you discard a Namespace, check for issued ServiceAccount credentials.
Deleting an account revokes its token. Plan to
[restore those Namespaces manually](#restore-agents-with-legacy-serviceaccount-pats).

Run the current helper with administrator access to the old controller
(`OCC_URL`, `OCC_SERVICE_KEY_FILE`, `OCC_CA_BUNDLE`) and `kubectl` access to the
cluster. Protect all copies and input files. They contain Configurations,
workspace files, transcripts or credentials.

1. Export every Namespace from the old release:

   ```bash
   node scripts/split-layout-tenants.ts export --out /secure/occ/tenants.json
   ```

   If a successful API response is malformed, lacks required restoration fields,
   or reports unreadable saved Agent settings, export
   exits nonzero without writing a bundle. Restore the API response path and
   rerun export, then check its Namespace inventory before continuing.

   It reads `AGENTS.md`, `SOUL.md`, `IDENTITY.md` and `USER.md` only where
   [workspace routing](workspace-routing.md) is configured and the Agent runs.
   Step 2 copies the whole workspace instead.

2. Copy each running Agent's Harness workspace and Gateway state:

   ```bash
   ARCHIVE=/secure/occ/tenant-archive
   mkdir -m 700 -p "$ARCHIVE"
   kubectl get pods -A -l openclaw.dev/agent --field-selector status.phase=Running -o jsonpath='{range .items[*]}{.metadata.namespace} {.metadata.name} {.metadata.labels.openclaw\.dev/workload-role} {.metadata.labels.openclaw\.dev/agent}{"\n"}{end}' |
   while read -r ns pod role agent; do
     case $role in
       gateway) paths='.openclaw/state .openclaw/agents/main/agent .openclaw/media .openclaw/agents/main/sessions' ;;
       agent) paths='workspace .codex/generated_images' ;;
       *) continue ;;
     esac
     kubectl -n "$ns" exec "$pod" -c "$role" -- tar -C /home/node --ignore-failed-read \
       --exclude=codex-home --exclude='.oce-workspace-setup.*' -cf - $paths \
       >"$ARCHIVE/$agent-$role.tar" </dev/null || echo "failed: $agent $role"
   done
   ```

3. List the values you must supply. Before deleting any tenant, put every value
   in a `0600` file such as `/secure/occ/source-values.json`. Use the old Namespace
   name and Source name as keys, for example `{"team-a": {"model-key": "..."}}`.

   ```bash
   jq '.namespaces[] | {name, sources: [.credentialSources[].name]}' /secure/occ/tenants.json
   ```

4. Delete the tenants on the old release. The command refuses ambiguous source
   IDs that the import map cannot represent, preserving those resources for manual
   restoration. It also refuses if a Namespace gained an Agent or Source after the export, or if the export could not read an
   Agent's workspace files; once step 2 has the copy, add
   `--allow-unread-workspace-files`:

   ```bash
   node scripts/split-layout-tenants.ts discard --bundle /secure/occ/tenants.json \
     --yes --allow-unread-workspace-files
   kubectl get namespaces -l openclaw.dev/gateway-namespace
   ```

   Continue when no `oce-gateways-*` namespace is left. A Configuration that no
   Agent uses is not exported and blocks its Namespace's delete; the error says
   how to find and delete it. Then run `discard` again.

5. [Upgrade the control plane](production-upgrade.md#upgrade-the-control-plane)
   and the runtime as usual.
6. Re-create the tenants under new Namespace names. `--skip` leaves out a
   Namespace you no longer need, such as an unused `default`:

   ```bash
   node scripts/split-layout-tenants.ts import --bundle /secure/occ/tenants.json \
     --source-values /secure/occ/source-values.json --map /secure/occ/tenant-ids.json \
     --rename team-a=team-a-2 --skip default
   ```

   Import checks the destination controller on each run, including when you
   resume. It uses the permissions of a readable Namespace to check that the
   controller has retired Namespace Secrets. If none is visible, import creates
   the first requested Namespace to run the check. A failed check can leave that
   Namespace empty. Import stops before it saves the ID map or copies tenant data.

   Give each selected source Namespace a distinct target name. Import refuses
   overlapping `--rename` targets or two selected sources that resolve to one
   Namespace through saved IDs or existing names, before it changes the target
   or saves the map. A skipped source without a saved destination reserves
   nothing; a saved destination stays reserved even while its source is skipped.
   Choose separate targets or skip a source; review an old conflicting map and
   any already imported resources before retrying. Malformed saved IDs and duplicate
   source Namespace IDs, including skipped sources, are refused before any API request.
   Import also refuses source IDs shared by different resource kinds or
   Namespaces, including skipped sources: its flat map cannot keep their destinations separate. Preserve the
   export and restore those colliding resources manually; do not alter IDs in the bundle.

   Automatic import leaves [development mode](../../reference/agents/deployment.md#development-mode)
   off. Use `--no-deploy` to skip all deployments. Review each restored Agent
   that needs this mode, then run `occ agent deploy NEW_ID --development`.

   Import creates the Namespaces and exits `3` while they are `provisioning`.
   [Grant tenant RoleBindings](production-agents.md#grant-tenant-rolebindings)
   for each one, then run the same command again. The ID map records every old
   and new ID. If a Source already exists without a saved mapping, the importer
   stops. Verify the exact Source you enrolled and record its new ID under the
   original ID in the map's `ids` object before retrying. A matching name alone
   cannot establish which value the Source holds.

   If a write's response has an unexpected status, resource identity,
   or success/error envelope, reconcile that write before resuming; it may already have committed. Redirects are refused: correct `OCC_URL` instead of replaying a write through a redirect. Failed or deleting Namespaces require
   lifecycle recovery, not another RoleBinding wait. Exit `4` lists failed
   deployments and access bindings the importer could not re-create. The ID map
   omits those bindings, so each rerun lists them again and exits `4`, also
   after you re-create them by hand. Exit `0` does not restore bindings to old
   Agent revisions; the import only logs them.

   The importer remaps direct ServiceAccount references in Presets it creates.
   It leaves existing mapped Presets unchanged. Review those references before
   reuse. See the [tenant restore flow](../../flows/tenant-restore.md).

7. Put each Harness workspace back once the new Agent's Harness Pod runs:

   ```bash
   for tarball in "$ARCHIVE"/*-agent.tar; do
     old=$(basename "$tarball" -agent.tar)
     new=$(jq -r --arg old "$old" '.ids[$old] // empty' /secure/occ/tenant-ids.json)
     [ -n "$new" ] || { echo "skipped: $old was not imported"; continue; }
     read -r ns pod < <(kubectl get pods -A --field-selector status.phase=Running \
       -l "openclaw.dev/agent=$new,openclaw.dev/workload-role=agent" \
       -o jsonpath='{.items[0].metadata.namespace} {.items[0].metadata.name}')
     [ -n "${pod:-}" ] || { echo "skipped: $new has no running Harness"; continue; }
     kubectl -n "$ns" exec -i "$pod" -c agent -- tar -C /home/node --no-overwrite-dir -xf - <"$tarball" \
       && echo "restored $old -> $new" || echo "failed: $old -> $new"
   done
   ```

8. Check the Agents (`occ agent list`) and resolve any failed deployments.

### Restore Agents with legacy ServiceAccount PATs

The helper can re-create account records. It cannot reissue a token or
restore an Agent that used a direct ServiceAccount binding. With a current
bundle, use `--skip OLD_NAME` for each affected Namespace and restore it
manually. For a historical export, restore from your saved records.

In the target Namespace, [issue a fresh ServiceAccount PAT](../../reference/service-accounts.md#account-and-credential-lifecycle).
Update each binding to use the returned `data.credentialSourceId` when you
[create the Dedicated Codex Agent through the API](deploy-first-agent.md#2-create-the-configuration-and-agent).
Follow the guide to grant Source access and deploy. Record the new Agent ID to
match its workspace archive. Remove direct ServiceAccount selections from any
imported Presets you plan to reuse.
