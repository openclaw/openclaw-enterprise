# Upgrade surface dispositions

This table belongs to the [upgrade checklist](upgrade-checklist.md).

Before restarting an OpenClaw Agent, pause active goals. In each requesting
chat, run `/subagents list`, then `/subagents info <number>` for each listed
worker. Record **Session** and **SessionId**. If a worker is waiting on a
child, check that worker's chat or ask someone with access to check it.

If an older Gateway stops recognizing a resumed worker's run ID, use
`/subagents info <full-session-key>` in the requesting chat. A session can
host another task. Match the session ID and task, check **Delivery**, and
confirm the parent received the intended result.

After you
[record the starting state](upgrade-checklist.md#record-the-starting-state),
assign every surface a disposition and plan its required operator action before
you [apply the release](upgrade-checklist.md#apply-the-release-in-dependency-order).

Before changing workspace defaults, [check pending workspace files](../topics/workspace-files.md#check-pending-files-before-an-upgrade).
Include stopped Agents that have never deployed and requests that have
not created an Agent yet.

After an Agent restart, older OpenClaw Gateways can omit `skill_library`
when you click **Resume**. That change can start a new Codex thread.

To resume with your current chat permissions, confirm that the intended goal
is paused, no work is pending, and nobody else is changing the goal. Type
`/goal resume` once in the original chat. The command can reopen a completed
goal. If you already clicked **Resume**, check the outcome in the chat
without sending the command.

A restored chat can show a worker's reply even if a new Codex parent thread
can no longer assign that worker a task. Check the last task and any writes
before assigning more work. With Codex 0.164.0, a worker resumed after
shutdown can use the parent's model even if the worker ID stays the same.
If the next task requires a specific model and you can't verify the selection,
select the model explicitly when starting a new worker for that distinct task.

On OpenShell, a controller that predates credential routes for every process in
the Sandbox cannot configure or withdraw a revision that names `/**`. Sandbox
policies already applied stay as they are. A Source update fails for every
Agent that shares the Source, and a withdrawal is accepted but not applied
until the controller is upgraded again. Before rolling back to it, stop the
Agents deployed after the upgrade.

Back up the original Kubernetes Secrets for each Agent's app-server token and
local Gateway password, if configured. Recreating projected Secrets cannot
recover them. After a restore, read the
[runtime credential status](../../reference/console/create-and-deploy.md#initial-runtime-credentials).
If `transportConfigured` is false for an Agent with revision history, restore
its missing Secrets before redeploying. Verify model access separately.

| Surface                                                | Disposition                                         | Upgrade behavior                                                                                                                                                                                                                                                                                                               | Required operator action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------ | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Controller, worker, and Console assets                 | Replace                                             | The controller image owns all three.                                                                                                                                                                                                                                                                                           | Roll out API and worker together. Verify the embedded source commit and both observed image digests or IDs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| PostgreSQL schema and migration-owned data             | Auto-migrate and preserve                           | The canonical migrator applies supported pending migrations before API and worker startup. An image rollback does not reverse them.                                                                                                                                                                                            | Run migration preflight, inspect pending migrations, retain the receipt, and stop all old writers. The image helper stops only the API and worker. Prefer a reviewed forward fix after commit.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Gateway SQLite databases                               | Rehearse runtime rollback                           | A runtime upgrade can advance OpenClaw’s shared and per-Agent SQLite schemas. The upgrade helper’s `--preflight-only` check does not test whether the recovery runtime can read them.                                                                                                                                          | On a [consistent copy isolated from production](production-handoff.md#prepare-recovery-and-update-acceptance), complete a test turn in an existing conversation with the candidate runtime. Stop it and start the recovery runtime on the same data. [Reopen the conversation](production-handoff.md#check-conversation-continuity), find the new reply and verify another turn succeeds. If startup refuses a newer schema, keep the data and choose a compatible runtime. Restoring an earlier backup discards later writes.                                                                               |
| Installation YAML                                      | Reconcile manually                                  | API and worker read it independently at startup. Updating a protected file alone does not reload either process.                                                                                                                                                                                                               | Reconcile every Driver, Backend, image, network, storage, logging, and Preset-file setting. Update the mounted Secret or file and restart API and worker.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| IAM, Backends, and control-plane records               | Preserve and reconcile                              | Namespaces, Roles, AccessBindings, service accounts, Backends, deployment work, and audit records persist in PostgreSQL; external identity providers and sinks do not.                                                                                                                                                         | Compare counts and stable IDs, retain service-principal ownership, finish or resolve active work, and verify audit and observability delivery.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Helm chart and cluster prerequisites                   | Reconcile manually                                  | Helm reconciles chart-owned resources. CRDs, node assets, storage classes, cluster overlays, and external controllers may have separate owners.                                                                                                                                                                                | Diff the rendered candidate against live resources. Preserve reviewed RBAC, selectors, NetworkPolicies, sidecars, probes, Gateway and HTTP routes, certificates, DNS rewrites, CSI and local-path settings, proxy rules, and seccomp profiles. Apply prerequisites before workloads need them.                                                                                                                                                                                                                                                                                                               |
| Bundled Collector configuration                        | Reconcile manually                                  | The Collector reads the operator-created Secret named by `logging.collector.configSecretName`. Helm never updates it, so the previous release's log filtering remains.                                                                                                                                                         | [Refresh](../observability.md#refresh-the-collector-configuration-on-upgrade) `collector.yaml` and `kubernetes.yaml` from the release source, merge reviewed local changes, and restart the Collector.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Default and file-backed Presets                        | Create missing; refresh untouched; reconcile edited | Startup creates missing names in each eligible Namespace. With `includeDefaults` enabled, it also [refreshes](../../reference/presets.md#bundled-default-upgrades) copies still equal to an earlier shipped bundled default, keeping their IDs. Copies matching no shipped version, and `presets.files` copies, are preserved. | Per Namespace, save `occ preset get ID -o json` per default copy before and after: a refreshed copy keeps its ID with the new template; refusals log `presets.default-refresh-skipped`. Its `installation-defaults-refresh` audit event (`version`, `previousVersion`) is [database-only](../topics/audit-log.md#access-and-limitations). For edited copies and file-backed Presets, compare persisted templates with candidate files and `PATCH` intended same-name Presets in place so IDs, IAM grants, and bookmarks remain stable. Remove obsolete copies only after checking exact-resource references. |
| Agent draft and Configuration metadata                 | Preserve                                            | PostgreSQL stores Agent drafts, Configuration metadata, references, and version relationships. A deployment snapshots the current draft rather than replaying the selected version.                                                                                                                                            | Review drafts before a runtime release. Preserve IDs and do not assume a bundled default rewrites saved Configuration JSON.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Saved OpenClaw chat models                             | Reconcile before removing a model                   | A saved worker can still display a removed model. Its next task can clear that choice and use the Agent default, even if new workers have a different default.                                                                                                                                                                 | Before an upgrade or rollback removes a model, pause affected goals and let pending work finish. In each affected chat, including saved workers, select a provider and model available on both releases. Check which model handles the next authorized turn.                                                                                                                                                                                                                                                                                                                                                 |
| Configuration values                                   | Preserve in the selected ConfigurationDriver        | The current Kubernetes Driver stores values in ConfigMaps; the filesystem development Driver uses `occ_configuration_data`. Switching Drivers does not migrate values.                                                                                                                                                         | Inventory and back up the active Driver's storage. Keep the Driver identity stable, or run a separately reviewed data migration before changing it.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Runtime image selection                                | Reconcile manually                                  | Restarting the API and worker alone creates no Agent revisions. Kubernetes Compute uses configured images for new deployments. Without a repository network policy, a revision uses its saved images or the current defaults if none were saved. With that policy, it must have saved images that match the configured images. | Use the [runtime upgrade procedure](production-upgrade.md#upgrade-agent-runtimes) to pin the Gateway and Agent runtime images by digest. The production helper restarts the API and worker and deploys new revisions for the recorded running Agents. Leave stopped and deleting Agents untouched.                                                                                                                                                                                                                                                                                                           |
| Agent revisions and Kubernetes workloads               | Preserve or redeploy deliberately                   | Controller-only releases do not request deployments, but the new worker can restart existing Agent Pods once, and a broker restart can fail repository-bound versions and queue retirement. Runtime releases save replacement versions through the ordinary deployment path. Projected runtime Secrets and Pods are recreated. | Record the fleet first, allow replacement capacity and downtime, wait for durable deployment success, and verify the selected version and Pod digest. Never replay an unknown deployment response until version history shows whether OCC accepted it.                                                                                                                                                                                                                                                                                                                                                       |
| Goals and delegated tasks                              | Settle before an Agent restart                      | A chat can look idle while a subagent works or a turn is queued.                                                                                                                                                                                                                                                               | Ask users of affected Agents to pause active goals and stop submitting tasks. Wait for pending work to finish and confirm each parent received its results. If an outcome is unclear, check the original task and its effects before proceeding. After replacement, reopen the same chat and resume the paused goal once. Do not resend the task.                                                                                                                                                                                                                                                            |
| Credential Sources and Clients                         | Preserve metadata and backing storage               | PostgreSQL records the registrations. OCC TokenService uses the Secret Driver. If you restore only the store’s identity marker, a static Source can still report `ready` even when its credential is missing. OpenShell manages its own Providers and Workspace Secrets.                                                       | Back up the configured stores with the database. Restore the complete stores before starting the API or worker. Before reopening access, check bindings and grants, then verify provider access with an authorized operation that uses the restored credential. Keep values out of upgrade evidence. For obsolete Namespace Secrets, use the [installed release](one-off-upgrades.md#prepare-the-maintenance-window).                                                                                                                                                                                        |
| Repository access and broker state                     | Reconcile durable inputs; recreate sessions         | Repository metadata, broker image, service name, CA, runtime policy, volumes, and external GitHub App grants must remain compatible. Broker sessions are ephemeral and image rollout does not expand external installations.                                                                                                   | Preserve the exact Service name, hostname, certificate, and CA until old sessions drain, along with repository volumes and grants. A lost session can fail its version; inspect cleanup and explicitly deploy a new authorized version when needed. Verify clone and the required read or write operation.                                                                                                                                                                                                                                                                                                   |
| Plugin integrations                                    | Reconcile manually                                  | Catalogs, policy, credentials, and external authorization are independent of an image replacement.                                                                                                                                                                                                                             | Reconcile catalog availability, reviewer policy, NetworkPolicies, Source bindings, and external grants. Verify a representative tool call.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Authentication, TLS, and routing                       | Preserve and reconcile                              | Auth secrets, hostnames, cookie scope, certificates, Gateway routes, and trusted-proxy CIDRs are operator-owned. Auth sessions may be invalidated when these change. Restarting the API resets its password failure counts and sign-in delays, even when PostgreSQL keeps the sessions.                                        | Preserve stable secrets when sessions should survive. Reconcile origins and routes with the live hostname, and verify human login, service-key access, workspace routing, and native admin access. If [password sign-in limits](../../reference/authentication.md#session-lifecycle) must survive the restart, defer it unless an independent control counts earlier failures and enforces the required limits on every route to password sign-in.                                                                                                                                                           |
| PostgreSQL, workspace, gateway, and repository volumes | Preserve                                            | These survive only while their external database, PVCs, k3d volumes, or Compose volumes remain. Images do not recreate them.                                                                                                                                                                                                   | Keep the existing resources and reclaim policies. Do not delete these to force an upgrade through.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Native-admin pod-local edits and broker sessions       | Recreate or discard                                 | Pod-local changes and in-memory sessions disappear when the owning Pod restarts. Managed Configurations and PVC data persist.                                                                                                                                                                                                  | Move intended configuration into a managed resource before rollout. Worker maintenance replaces a broker session that the service recorded as disposed, which recreates the dedicated Codex Pod; inspect other lost sessions and retained cleanup obligations.                                                                                                                                                                                                                                                                                                                                               |
| Long-lived local profile state                         | Preserve and reconcile manually                     | Compose files, bind mounts, kubeconfig, cluster name, image tags, private state files, and named volumes sit outside the release image.                                                                                                                                                                                        | Update every image consumer, retain PostgreSQL and k3d volumes, add new mounted files explicitly, and verify rendered Compose and Helm configuration before recreating only affected services. A custom retained topology needs its own procedure.                                                                                                                                                                                                                                                                                                                                                           |

## Check a fresh Strands Box workspace

Before scheduling downtime, rehearse the target controller with the exact
Gateway and companion images you plan to keep. In an isolated installation,
create a new Agent with [initial workspace files](../../reference/agents/workspace-files.md#initial-contents-at-creation).
Put a distinctive line in `USER.md`. Confirm the first deployment succeeds,
then reload the file and check the line. Restarting an existing Agent can
skip the OpenClaw version and template checks when its workspace already
has a matching setup marker.

If setup fails, keep the working controller and image pair together.
On [stock EKS](../integrations/build-strands-box-companion.md#plan-eks-maintenance),
stop if either image needs replacing.

Before changing controller versions, [retire managed stock Box revisions
with the original API and Worker](../integrations/build-strands-box-companion.md#upgrade-or-roll-back-the-image-pair).
Confirm managed credential cleanup even for Agents without Git access.
After the change, deploy new revisions from reviewed drafts.

For managed Agents with Git access, also check the
[repository restart assessment](../../reference/repository-credentials/worker-replacement.md).
Even with unchanged image digests, Kubernetes Compute can reject a saved
revision if the controller changes the startup or workspace setup code.

## Compare Gateway schema versions

Before scheduling downtime, [select matching image pairs](published-images.md#pull-a-matching-pair)
for the target architecture. Save the recovery runtime digest in
`RECOVERY_RUNTIME_IMAGE` and the candidate runtime digest in `RUNTIME_IMAGE`.
With both images local, run this Bash check with Docker and jq.

```bash
(
  schemas() {
    [[ $1 =~ ^([a-z0-9][a-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$ ]] ||
      { echo "Select a verified runtime digest." >&2; return 1; }
    docker run --rm --pull=never --network none --read-only --entrypoint node "$1" \
      -p 'JSON.stringify(require("/app/node_modules/openclaw/package.json").openclaw.schemaVersions)'
  }
  candidate=$(schemas "${RUNTIME_IMAGE:?}") || exit 1
  recovery=$(schemas "${RECOVERY_RUNTIME_IMAGE:?}") || exit 1
  jq -en --argjson c "$candidate" --argjson r "$recovery" '
    def valid: type == "number" and . > 0 and . <= 9007199254740991 and . == floor;
    all("state", "agent"; . as $key |
      ($c[$key] | valid) and ($r[$key] | valid) and $r[$key] >= $c[$key])
  ' >/dev/null || { echo "Hold the upgrade. Check both schemas and choose a compatible recovery pair." >&2; exit 1; }
  printf 'Candidate %s %s\nRecovery %s %s\n' \
    "$RUNTIME_IMAGE" "$candidate" "$RECOVERY_RUNTIME_IMAGE" "$recovery"
)
```

A failed read, a missing version or a lower recovery version for either database
stops the check. Resolve the read failure or select another recovery pair.

Exit 0 means both declared versions meet the minimum. Record the output, check
PostgreSQL compatibility separately and rehearse a return on isolated data.
Verify that the recovery runtime reads a reply written by the candidate and
can continue the same conversation.

## Check a saved OpenShell policy

An earlier controller can read a new Agent revision and still reject its
credential policy when you withdraw access. Check the policy before switching
back. Use an isolated [restore made after the last acknowledged write](upgrade-baseline.md#restore-the-retained-candidate-database).
First require the return image's migration history check to pass.

This check covers one active OpenShell revision with staged delivery of a direct
credential binding. Set the four IDs from the frozen inventory. Pin
`CONTROLLER_IMAGE` by digest to the exact return image. Export
`OCC_DATABASE_URL` privately for the restored database's application role, using
password authentication. Give the container access only to the copy and supply
its trusted database CA if required. From the checkout containing the check,
mount just the script, readable by the image's normal user.

```bash
docker run --rm --read-only --env NODE_ENV=production --env OCC_DATABASE_URL \
  --mount "type=bind,src=$PWD/scripts/check-openshell-return-policy.ts,dst=/app/scripts/check-openshell-return-policy.ts,readonly" \
  "${CONTROLLER_IMAGE:?}" /app/scripts/check-openshell-return-policy.ts \
  --installation-id "${INSTALLATION_ID:?}" --namespace-id "${NAMESPACE_ID:?}" \
  --agent-id "${AGENT_ID:?}" --revision-id "${REVISION_ID:?}"
```

Require exit zero, `result: rendered`, and the expected IDs. The return image's
Driver compiled the routes and rendered the saved policy against its saved
defaults for both credential owners. Repeat for each applicable revision.
A rejection, missing result, or inconclusive check leaves the return unverified.

The check reads a snapshot. It does not contact a Sandbox. In the isolated
rehearsal, still verify the loaded policy and observe each withdrawal complete.
HTTP 202 means the controller accepted the request. The credential can remain
attached while the withdrawal is pending.
