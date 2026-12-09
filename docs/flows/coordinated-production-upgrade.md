---
created: 2026-09-23
updated: 2026-12-08
last_updated_session: authoring-run/ff33f2e8-13a8-49f2-97a2-9e7942dab616
---

# Production image upgrade flow

## Overview

Upgrades OpenClaw Control Plane (OCC) and Agent runtimes.
See [channel transitions](channel-egress.md#0-install-or-upgrade-channel-routing) and [Gateway conversion](../guides/deploy/gateway-routing-upgrade.md).

## Entry Points

- Run `scripts/upgrade-production-images` with reviewed inputs, or use `occ installation upgrade` with a private operator profile.
- Stderr phases are advisory; `--verbose` shows native output.
- Required: healthy Helm release with chart-owned initializer, matching OCC/Kubernetes Installation
  IDs and complete authorized inventory without active deployments.
- Source: `scripts/upgrade-production-images`,
  `packages/occ/src/deployment-inventory.ts:readDeploymentInventory`,
  and `packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`.

## Flow

```mermaid
graph TD
    OP["Private operator profile"] --> CLI["Installation upgrade CLI"]
    CLI -->|Plan| PL["Preview target and effects"]
    CLI -->|Status| ST["Compare local evidence scans"]
    CLI -->|Migration check| MC["Match deployed inputs and check history"]
    CLI -->|Preflight or apply| A
    A["Validate inputs and inventory"] --> RR{"Operation admitted?"}
    RR -->|No| X["Retain evidence"]
    RR -->|Yes| B["Check image compatibility<br/>and run rehearsal Jobs"]
    B --> V{"Startup/history/cleanup confirmed?"}
    V -->|No| X
    V -->|Yes| R{"Preflight only?"}
    R -->|Yes| S["Exit unprepared<br/>Status 1 if original worker required"]
    R -->|No| T["Save prepared recovery record"]
    T --> C["Read live Secret/Helm state"]
    CLI -->|Resume| C
    C --> RC{"Recover interrupted candidate?"}
    RC -->|No| D{"Candidate deployed?"}
    RC -->|Yes| AR["Verify and recover candidate"]
    AR -->|Refused| X
    AR -->|Acknowledged| I
    D -->|No| RI{"Secret and writer checks permit shutdown?"}
    RI -->|No| X
    RI -->|Yes| CH{"One-off channel transition?"}
    CH -->|Yes| CP{"Writer previews passed?"}
    CP -->|No| X
    CP -->|Yes| AS["Stop Agents or verify recorded Stops"]
    AS --> WR{"Writer identities and receipt match?"}
    WR -->|No| X
    WR -->|Yes| E["Check Worker and required inventory<br/>before stopping writers"]
    CH -->|No| E
    E --> DBP{"Separate migration still required?"}
    DBP -->|Yes| PAUSE["Exit 3 with writers stopped"]
    PAUSE --> MA["Apply and verify SQL"]
    MA -->|Unresolved| X
    MA -->|Verified and cleaned| F["Resume with checked history"]
    PAUSE -->|Verified manual migration| F
    DBP -->|No| G
    F --> C
    G{"Helm completes?"}
    G -->|No| H["Inspect migration/release before retry"]
    H --> C
    G --->|Yes| I["Verify OCC rollout"]
    D -->|Yes| I
    I --> J{"Runtime release?"}
    J -->|No| AC{"Selected Agent still Ready?"}
    AC -->|"Yes or not selected"| K
    AC -->|No| X
    J -->|Yes| L["Reconcile journal and deploy Agents"]
    L --> M{"Deployment accepted?"}
    M -->|Unknown or refused| X
    M -->|Yes| O["Check revisions, Pods and Doctor"]
    O --> K
    K{"Helm and both writers verified?"} -->|No| X
    K -->|Yes| DONE["Record completion"]
```

## Execution Trace

### 1. Prepare the candidate

`internal/occcli/installation_upgrade.go:installationUpgradeCommand` calls
`scripts/upgrade-production:main`. `report_status` compares local evidence.
Plan checks profile, images and HEAD. `profile_input` requires colocated profile and receipt.
`published_image_pair` checks GHCR packages, digests, source, tags and attempts.
Operators authenticate receipts. Resume and migration apply recover journaled
digests. Preview shows target and CA. Apply and resume recheck approval.

Both entrypoints refuse active kubectl preferences. Approved exec plugin environments
must already disable preferences. Private snapshots reject built-in `auth-provider`.
Profiled recovery rechecks target, CA and parameters under lock.

Before `scripts/upgrade-production-images:prepare_upgrade`, the helper refuses
other Helm stores, [endpoint and TLS overrides](../guides/deploy/production-upgrade.md),
[token and impersonation overrides](../guides/deploy/production-upgrade-command.md#run-the-image-upgrade),
source mismatch, chart edits or symlinks, and evidence or baseline aliases.
Preview rejects `preprovisionedNamespace` bindings. Preparation rechecks the baseline (`preprovisioned-namespace.err`).

`check_migration` matches deployed and rendered inputs, checks revision around
the read-only Job and requires recognized history and UID-bound cleanup.
Uncertain creation retains evidence and lock.

`matches_yaml` compares candidate, [baseline](../guides/deploy/upgrade-baseline.md#record-the-release-and-its-configuration)
and live mappings. Invalid inputs or evidence yield `Cannot compare upgrade YAML`.
`validate_candidate_inputs` rejects `slackProxy` and `api.channelDirectoryProxyUrl`
before plan, apply or preflight. `scripts/upgrade-gateway-routing.py:validated_baseline`
checks both files for equivalent routing. The helper compares the resulting
copies and preserves the original files for recovery.
Other exceptions cover curated Codex plugins, registration wrapping and
retired `agentNativeAdmin.sharedCookieDomain`. Immutable switches require string keys.

For split stock Box images, `preview_inputs` and `check_stock_box_images` reject
fresh runtime selection. Recheck against the live Secret. Preserve prepared recovery.

Reject extra active Deployments or StatefulSets matching the drain selector.
`read_restart_inventory` rejects incomplete inventory and pending deployments.
Retained running Agents need readable Harness settings and an accepted
[restart assessment](../reference/repository-credentials/worker-replacement.md).
Unknown assessments block rehearsal. Before switching controller digests,
check each selected revision’s `sandboxDriverId`, including during Stop and deletion.
Older Harness descriptors suffice for retirement. The enabled channel migration
handles selected revisions separately.

Failed activation can leave managed Box material. When controller digests change,
the Worker Job checks managed admissions alongside Installation identity,
including on resume. Selection, deletion, pending Stop or no successful latest
Stop after admission blocks the switch. Verify removal separately. Superseded
Stops can report success.

Runtime upgrades check running replacements’ drafts, images, sizes, versions and Namespace readiness. Repository cleanup may continue.

`deploymentInventorySnapshot` refuses missing or mismatched work in one State snapshot. `findRevisionForBrowsing`
reports unreadable snapshots as unknown and propagates database or identity errors.
`readDeploymentInventory` gives Compute ten seconds outside transactions, then
rechecks fleet authorization and Driver selections. Owner failures return unknown.

`scripts/upgrade-evidence.py:validate_compatibility` checks [PostgreSQL results](../guides/deploy/production-upgrade.md#upgrade-the-control-plane)
and image digests. With reports, preview and preflight warn unless the sole history
result is `current`. `unsupported` wins. Warnings never block.
Qualify recovery separately. Resume verifies hashes.

Authorized reads bracket runtime inspection. `verify_agent_continuity` records
revision and Driver roles in `agent-continuity.json`.

Repository credentials require immutable images and common node architecture.
`scripts/upgrade-image-identity.py:read_platform` verifies OCI hashes (2 MiB per
blob, 32 MiB total). `scripts/upgrade-repository-image-probe.ts:main` probes
before preparation and resume. Its negative control needs an absent socket
and Docker-confirmed broker exit without OOM or daemon error.

Changing immutable Secret data requires a staged successor via `--candidate-values`.
`prepare_upgrade` checks both identities, unrelated data and candidate YAML.
`upgrade-evidence.py` binds the snapshots. Prepared attempts retain their recorded Secret.

`preflight_startup` dry-runs Certificate admission before Jobs (45-second
timeout, 30 for the webhook). Failure keeps protected diagnostics, blocks shutdown.

`scripts/upgrade-startup-preflight.ts` builds single-Pod Jobs with candidate
images, credentials, mounts, deadline and zero retries. UID changes, multiple
children or Job failure override Pod success. A refusal reports an unstarted
Pod's last Warning.

`migrationMode` rejects invalid and new-install Jobs. `migrationJob` keeps
policy labels. Separate mode (`--require-current`) requires
`migration.checked-for-installation`.

`--check` and `--check-for-installation` call
`scripts/migration-history.mjs:migrateWithHistory`.
[0095/0097 preflight](production-startup.md) refuses cutover and OAuth blockers
before shutdown. For every supported schema with legacy Proxy delivery, both
commands run the migration's settlement check in a read-only transaction.
The migration checks again before removing the old Sources. Cleanup advice
requires a failed Job whose sole migration event confirms refusal.

The API Job tests themes. Both Jobs check candidate startup with Helm routing
and token readability without database access.

`connectionPlan` retains private OIDC CA mounts and database preload. A read-only
`OCC_DATABASE_URL` query compares Installation IDs with OCC and the Secret
(five seconds per statement or lock, 15 overall). Logs omit connection errors
and rows.

`preflight_resume` checks history and writer identities before shutdown or Helm,
even when stopped. Completed Helm releases skip these Jobs. Preflight verifies
Job and Pod identities around log retrieval and rejects NUL bytes.
`formatStartupConfigurationFailure` reports up to 32 field diagnostics.

Kubernetes Compute uses the Pod service account and refuses single-cluster
[split-layout Gateway storage](../reference/drivers/kubernetes-compute.md#existing-split-layout-installations).
Automatic deployment leaves [development mode](../reference/agents/deployment.md#development-mode)
off. The candidate checks each workload with its selected Sandbox before
Stop. A refusal requires manual deployment after upgrade. If full drafts
exceed the 1 MiB Secret limit, preflight omits Configuration values. If even
the delivery inputs cannot fit, the upgrade stops.

Two-cluster Jobs check API Pod, proxy and optional log/Event access, and Worker
Pod patch and Job get, create and delete access. Missing grants require the
[execution chart upgrade](../testing/kubernetes.md#upgrade-the-execution-chart).
Verify enforcement of default-deny and dependency egress policies.

Writers keep serving during preflight. `scripts/upgrade-preflight-state.py`
records create intent and acknowledged UIDs. [Cleanup](coordinated-production-upgrade/preflight-cleanup.md)
confirms that Jobs and children are gone before deleting dependencies. Unknown
consumers retain them.

After cleanup, recheck recorded migrator and CA Secret identities before writing
`startup-preflight-passed`. For immutable switches, preparation then rechecks both
Installation Secrets. Failure leaves the marker.

Standalone preflight prepares no deployment. Original-worker requirements
produce `preflight-blocked-original-worker` and exit 1. Apply refreshes inventory
and binds candidates, inventory and target parameters. On interruption, retain
the lock and skip cleanup. Confirm termination and reconcile accepted operations
before unlocking. Follow the [maintenance freeze](../guides/deploy/production-upgrade.md).

### 2. Reconcile a prior attempt

Resume locks evidence and dispatch journals, checks prepared identities and
inputs, and requalifies images and nodes. Values must match baseline, candidate
or recorded predecessor and revision. Switches recheck both Secret UIDs and data.
`new_attempt` synchronizes evidence before publishing pointers.
Failed identity or history checks leave stopped writers down.
A verified candidate or recovery successor skips Helm submission.

For pending mutable Installation Secret writes, preparation and resume call
`check_installation_update_access` before stopping Agents or writers.
Denials block. Inconclusive reviews warn.

Before retry preparation or preflight, verify the submitted migration mode.
At the original separate revision, check both handoff identities, ownership
labels, zero replicas, no deletion, Pod absence and the Worker receipt.
Recheck Helm status and terminal initializers before submission.

For [same-candidate recovery](../guides/deploy/production-helm-recovery.md),
`scripts/upgrade-helm-state.py:recover` checks Helm payload, ownership, completed
Job and Pod, and security contexts. `pod_matches` compares resource quantities.
Reads use manifest namespaces and release ownership. `check-recovery` checks the
original attempt before preflight and both application identities before rollback.
Repeat admission before exclusive intent and dispatch. Accepted or uncertain
recovery permits readback only.

`require_absent` rejects predecessor-only resources through rollback and resume.
`verify_workload_changes` checks retired entries and placements before rollback,
and changed selections afterward. These checks leave resources intact. Match
changed nonnative specs and recorded UIDs, allowing resource-version changes.
Require pre-upgrade hooks and successor acknowledgement. Operators attest
client shutdown, exclusive ownership, resource reconciliation and database
history.

### 3. Quiesce writers and run the candidate release

Stop other writers and autoscalers. Keep nodes reachable.
`observe_quiescence_writers` saves live Deployments separately from PATCH inputs.

At zero Worker replicas, resume requires private `worker-stop-confirmed.json`
matching attempt, UID and generation before Agent Stop. Preserve PATCH inputs.
Skip Worker PATCH and inventory.

For a [one-off channel transition](channel-egress.md#0-install-or-upgrade-channel-routing),
check running Worker patch access. Preview running writers' PATCHes before Agent Stop.
If both stopped, verify recorded Stops. Recheck Deployments and receipt. Block
UID, generation or replica changes.

Running Workers require named patch checks and refreshed inventory.
Denials block. Inconclusive reviews warn. Inventory changes require recorded channel Stops. Preview Worker shutdown before API shutdown. Require zero-replica previews.

PATCHes test UID, fresh resource version and replicas. Before Worker shutdown,
`observe_stopped_writer` confirms zero replicas on the original API Deployment.
Conflicts may leave the API stopped. Worker acknowledgment requires UID,
next generation and zero replicas. Recheck Deployments and receipt after drain.

Separate mode verifies Secrets, records writer UIDs and generations, then exits 3.
Keep writers stopped and Secrets unchanged. Recheck generations before Helm.
[Managed apply](../guides/deploy/separate-database-upgrade.md) requires irreversible
SQL approval. Check writers and Worker receipt before intent and submission.
With pending SQL, apply locks tables and rechecks Installation ownership transactionally.
Unknown outcomes retain lock and kubeconfig. Clean up Jobs and Pods before
retrying verification. Resume requires both.

Preserve evidence and [reconcile partial quiescence](../guides/deploy/production-upgrade-recovery.md#restore-incumbent-api-access-after-partial-quiescence).
Destructive recovery requires human risk review.

After drain, run `verify_pair_nodes`. Helm status drift blocks writes
except live Helm v4 `.info.resources`. Replace settings atomically. Resource-version
checks preserve unrelated Secret data. Switches retain both Secrets and select
the successor and checksum in both writer templates.

`upgrade-helm-state.py:new_attempt` renders and dry-runs immutable values.
Hooks and initializer Pods receive `installation.upgradeAttemptId`.
`record_submission` saves intent and predecessor before `helm-started`.
Staging can resume if it matches. Intent survives retries.

`migrateWithHistory` checks Installation identity and history under lock.
Separate mode permits pending SQL before handoff. Resume requires fresh
`completed` history before changing settings or submitting Helm. Upgrade checks
again in the hook. Recovery skips it. Hook mode applies pending SQL.

### 4. Verify control-plane recovery

`scripts/upgrade-helm-state.py:verify_installation_consumers`

Verify images, replicas and Installation checksums. For reference switches,
check both Secret identities and controller and initializer mounts. Require one
named container per component, broker-enabled workers for restartable init
containers, and the same Installation ID from OCC.

Worker preparation re-renders launch requirements and maintains repository sessions
every 30 seconds until their deadline. It re-prepares other unfinished deployments.
Kubernetes Compute rolls changed Pod templates even with unchanged runtime
images and gates chat on readiness.
OpenShell's `verifyExistingSandbox` requires exact existing Sandbox content.
Generated commands need a new Agent revision. See the
[upgrade guide](../guides/deploy/production-upgrade.md#prepare-the-release).
Pod and [diagnostic](agent-deployment-diagnostics.md) changes apply on preparation
or deployment.

Repository-enabled releases verify Ready API/worker Pods, ReplicaSets, node
architecture and runtime image IDs against the qualified pair. The Driver checks
broker admission without a session. Pod identities must remain stable through
admission, dispatch and completion.

### 5. Deploy and verify the recorded fleet

`scripts/upgrade-production-images:confirmed_deployment_status` and
`scripts/upgrade-dispatch-state.py:transition`

Flush intent before dispatch. Unresolved intents block sends. The journal retains
accepted revisions, definite refusals (retryable on resume) and superseded receipts.
Replacements must name the current failed revision. [Reconcile](../guides/deploy/production-upgrade-recovery.md)
unknown outcomes and stale journals.

Polls check Namespace, Agent and deployment IDs before saving status.
Mismatches stop upgrades and preserve the last valid reply.

Status polls and active revision reads share the remaining fleet deadline.
At expiry, `fleet_read` can kill the local OCC process group with SIGKILL.
Remote deployments can continue. Check OCC before
[resuming](../guides/deploy/production-upgrade-recovery.md#resume-an-unfinished-prepared-upgrade).
Saved replies may predate this attempt.

Verify authorized deployment status, revisions and Ready Pods on the candidate digest.
[Storage migration and retries](../reference/drivers/kubernetes-compute/storage-and-credentials.md#gateway-storage)
gate runtime startup.

Replacement gateways run read-only `openclaw doctor --lint --json --severity-min error`
serially. `gateway_free_memory` requires one cgroup v2 reading above heap cap
plus 640 MiB or two above cap plus 256 MiB. After insufficient memory, Doctor requires fresh sufficient readings. A memory
timeout stops new checks. `revision_pod_change_since_ready` checks required Pods
even after Doctor failure. Missing, changed, restarting or unready Pods fail the upgrade.
See [Doctor recovery](../guides/deploy/production-upgrade-recovery.md#correct-a-doctor-failure).

### 6. Hand off application verification

`verify_agent_continuity` checks observed provider Harnesses remain running.
Each role needs one Running, Ready Pod. Replacement UIDs and completed init
containers qualify. Eight results leave uniqueness unknown.

After controller and Helm checks, `scripts/upgrade-deployment-identity.py:verify_completion`
requires both rollout UIDs and generations, each with one updated, available
replica. Preserve failed observations and reconcile writes.
Resume skips successful Helm and refuses after `completed`.

[Verify the release](../guides/deploy/production-upgrade.md#verify-the-release).
The [Console check](../release/container-promotion.md#verify-the-served-console)
accepts an image-bound digest.

### Read-only export after a split-layout refusal

[Split-layout export](../guides/deploy/split-layout-upgrade.md#export-and-re-create)
uses `scripts/split-layout-tenants.ts:createOccApi.expect` to reject malformed
responses. `importTenants` rejects shared destinations, preserves prior merges
and reserved IDs, and handles rename keys literally. Unsaved exact-name reuse
requires no Agents or Secrets.

## Debugging and Verification

- Check `helm-attempts/<UUID>/` render and dry-run output, and
  `preflight-<api|worker|migration>.log`, `-logs.err` and `-status.json`. For resume,
  use the current `upgrade-preflight-resume.*` directory.
- See [upgrade recovery](../guides/deploy/production-upgrade-recovery.md) for
  `native-command-failures.tsv`, migration journals and dispatch results.
- Compare `before-workloads.json` and `after-workloads.json` for controller-only
  rollouts. Check broker-affected repository versions separately.
- End-to-end proof requires credentials, production Kubernetes and distinct images.

## Related docs

- [Production upgrade guide](../guides/deploy/production-upgrade.md)
- [Production installation](../guides/deploy/production-installation.md)
- [Production Agent verification](../guides/deploy/production-agents.md)
- [Agent deployment reference](../reference/agents/deployment.md)
- [Production startup flow](production-startup.md)
- [Controller worker flow](controller-worker.md)
- [Authoritative platform design](../design.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-08 02:28: Check development requirements before automatic redeployment. (authoring-run/ff33f2e8-13a8-49f2-97a2-9e7942dab616 - d57d8c537529bd9d7f59d4e4a571eff210ca80c8)

- 2026-12-07 09:21: Keep the fleet read deadline and current recovery checks together. (authoring-run/642e8ef9-2aab-43b5-a799-41aaf0cc7d14 - 5dfd8a5771e3fda23b7dd586bca6d8a7fec51eb6)

- 2026-12-07 04:16: Recheck pending Secret writes on resume. (authoring-run/4cbd28c6-10f3-468e-9d03-f7e3f7ee4253 - d20a42a4e5be5d9158037d42b58a820111a29b7c)

- 2026-12-07 02:42: Verify both writers before completion. (authoring-run/0c893570-4707-4a65-b452-4b0c753de9bf - ff6135a9cb7a57753599d763a305df4b844fe512)

- 2026-12-07 01:56: Clarify Secret check order. (authoring-run/3963be59-491c-4204-bf2b-8720a4370eb2 - 3e9045957c5f115d55d0824a71ff481f04807ea8)

- 2026-12-06 16:29: Check managed Box retirement during application preflight. (authoring-run/b6c32ce6-af7a-47be-b915-6ae3731ebe45 - 4feba4ab96a2cf302af55fb99ad2bf0bc25f56cd)

- 2026-12-06 14:21: Check revisions during Stop and deletion. (authoring-run/0ff66eac-cf41-4041-a359-39a1c0729f10 - 8846ff074881dd46977f82168fc7b8dce77bb177)

[History](coordinated-production-upgrade/history.md)
