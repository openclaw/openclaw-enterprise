---
created: 2026-09-23
updated: 2026-12-09
last_updated_session: authoring-run/37417947-a4a1-482b-b3cc-8cc79ce3a24d
---

# Production image upgrade flow

## Overview

Upgrade OpenClaw Control Plane (OCC) and Agent runtimes.
See [channel transitions](channel-egress.md#0-install-or-upgrade-channel-routing) and [Gateway conversion](../guides/deploy/gateway-routing-upgrade.md).

## Entry Points

- Run `scripts/upgrade-production-images` with reviewed inputs or `occ installation upgrade` with a private profile.
- Phase messages are advisory. `--verbose` shows native output.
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
Plan checks images, HEAD and profile. `profile_input` requires a colocated receipt.
`published_image_pair` checks GHCR packages, digests, source, tags and attempts.
Operators authenticate receipts. Resume and migration apply recover journaled
digests. Preview shows target and CA. Apply and resume recheck approval.

Disable kubectl preferences for both entrypoints and approved exec plugins. Private snapshots reject `auth-provider`. Profiled recovery rechecks target,
CA and parameters under lock.

Before `scripts/upgrade-production-images:prepare_upgrade`, the helper refuses
other Helm stores, [endpoint and TLS overrides](../guides/deploy/production-upgrade.md),
[token and impersonation overrides](../guides/deploy/production-upgrade-command.md#run-the-image-upgrade),
source mismatch, chart edits or symlinks, and evidence or baseline aliases.
Preview rejects `preprovisionedNamespace` bindings. Preparation rechecks the baseline (`preprovisioned-namespace.err`).

`check_migration` matches deployed and rendered inputs, checks revision around
the read-only Job and requires recognized history and UID-bound cleanup.
Uncertain creation retains evidence and lock.

`matches_yaml` validates candidate, [baseline](../guides/deploy/upgrade-baseline.md#record-the-release-and-its-configuration)
and live mappings.
`validate_candidate_inputs` rejects `slackProxy` and `api.channelDirectoryProxyUrl`.
`scripts/upgrade-gateway-routing.py:validated_baseline` checks routing and preserves originals.
Exceptions cover curated Codex plugins, registration wrapping and retired
`agentNativeAdmin.sharedCookieDomain`; immutable switches require string keys.
`scripts/upgrade-helm-state.py:verify_archive_identity` accepts PVC expansion.
`validate_archive_transition` preserves cleanup during pauses. Helm waits for the reader.

For distinct stock Strands Box images, `preview_inputs` rejects fresh baseline selection.
`check_stock_box_images` precedes evidence allocation and repeats after Secret matching.
Controller-only upgrades and recovery continue. Extra active drain-selector Deployments or StatefulSets block preparation.

`read_restart_inventory` requires authorized inventory without nonterminal deployments. Running revisions need Harness settings and an accepted [restart assessment](../reference/repository-credentials/worker-replacement.md); unknown assessments block rehearsal. Runtime upgrades check replacement draft images, sizes, baseline versions and Namespace readiness, excluding stopped/deleting Agents and allowing pending repository cleanup.

`deploymentInventorySnapshot` rejects mismatched work in one State snapshot. `findRevisionForBrowsing` reports unreadable snapshots as unknown and propagates database/identity errors. `readDeploymentInventory` limits Compute to ten seconds outside transactions, then rechecks fleet authorization and Driver selections; owner failures return unknown.

`validate_compatibility` checks [PostgreSQL results](../guides/deploy/production-upgrade.md#upgrade-the-control-plane) and image digests. Warn unless history is solely `current`; `unsupported` wins. Qualify recovery; resume verifies hashes.

Authorized reads bracket runtime inspection; `verify_agent_continuity` records revision and Driver roles.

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
`migration.checked-for-installation`. After cleanup, record rechecked migrator
and CA Secret identities.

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

After cleanup, recheck switch Secrets and record `startup-preflight-passed`.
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

Before retry, verify migration mode, handoff identities, ownership, zero replicas,
no deletion or Pods, and the Worker receipt. Recheck Helm status and initializers.

For [same-candidate recovery](../guides/deploy/production-helm-recovery.md),
`scripts/upgrade-helm-state.py:recover` verifies the original Helm payload, ownership,
manifest namespaces, completed Job and Pod, security contexts and Kubernetes quantities.
Retries, rollback and resume preserve the observed claim UID and volume.
`check-recovery` rechecks admission and both application identities before preflight
and dispatch. Accepted or uncertain recovery permits readback only.

`require_absent` rejects predecessor-only resources through rollback and resume.
`verify_workload_changes` checks retired entries before rollback and changed selections
afterward. Match changed nonnative specs and UIDs; resource versions may change.
Require pre-upgrade hooks and successor acknowledgement. Operators attest client
shutdown, exclusive ownership, resource reconciliation and database history.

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

- 2026-12-09 10:02: Preserve cleanup on expansion. (authoring-run/37417947-a4a1-482b-b3cc-8cc79ce3a24d - 8328e85020494cb32cfd2e89ebe6a6aca37eb5f1)

- 2026-12-09 08:59: Accommodate archive PVC expansion. (authoring-run/c280248b-7a97-4bd8-ad29-1ada31efa71d - 8bf214528544d2e0a575b6fa7bfcfccb607db74d)

- 2026-12-08 20:35: Preserve archive cleanup. (authoring-run/9401be9c-50d0-4a53-b2ea-52a3cb996f27 - c05a8f4479ee69af722f805d021c0239050afc31)

- 2026-12-08 20:04: Track the retained StatefulSet claim and volume binding. (authoring-run/814f7680-dc71-475f-9ebd-62c0bfae5007 - 2d0f55d9a24ec524ca37f9a122fdc23164f1904b)

- 2026-12-08 15:30: Honor source claim observations during recovery. (authoring-run/8ca1a4a1-4448-4056-95b9-fa1cadba17df - 147cd9ff03aadf0aaf3f2a75cbb23288cb79bc87)

- 2026-12-08 15:21: Preserve archive retry identity. (authoring-run/a34a9f69-624b-490d-8478-94828c805681 - 2eceaa167791ca8cf13a84392581c089cbcac265)

- 2026-12-08 15:13: Verify partial archive opt-in. (authoring-run/7ac18159-d19e-468e-8626-00e7bbf867be - 233d051b4c9430ce51712c4f7c3c35c07681b2a3)

- 2026-12-08 15:02: Verify archive claims across retry recovery. (authoring-run/ff78a4b4-fc5e-40de-9ad5-68fdd975502f - 2f30f83b836c39e0a0242201097586f6dc50e9d6)

- 2026-12-08 12:09: Confirm retained archive claim identity. (authoring-run/6bc1f6a8-04f9-43f4-b820-96e0f67fdcc8 - e94a6424fec7e8699a69cda231e428921fa36a6f)

- 2026-12-08 11:53: Resolve archive identity before preparing Helm attempts. (authoring-run/becb3b6a-cbe6-4bb6-8dc5-e62dbf78768a - 6c6704ae30c21dcdff3d6a1b1ad7b0300a2dd9ec)

- 2026-12-08 02:28: Check development requirements before automatic redeployment. (authoring-run/ff33f2e8-13a8-49f2-97a2-9e7942dab616 - d57d8c537529bd9d7f59d4e4a571eff210ca80c8)
- 2026-12-07 09:21: Keep the fleet read deadline and current recovery checks together. (authoring-run/642e8ef9-2aab-43b5-a799-41aaf0cc7d14 - 5dfd8a5771e3fda23b7dd586bca6d8a7fec51eb6)

- 2026-12-07 04:16: Recheck pending Secret writes on resume. (authoring-run/4cbd28c6-10f3-468e-9d03-f7e3f7ee4253 - d20a42a4e5be5d9158037d42b58a820111a29b7c)

- 2026-12-07 02:42: Verify both writers before completion. (authoring-run/0c893570-4707-4a65-b452-4b0c753de9bf - ff6135a9cb7a57753599d763a305df4b844fe512)

- 2026-12-06 11:35: Trace the shared fleet deadline. (authoring-run/275e08e2-59f2-4dbf-8d0d-a0d32e0096b0 - 2101621165cbf746928e07ce0b195b7a63ec27ff)

- 2026-12-06 03:04: Verify the deployment identity before saving a poll result. (authoring-run/53138a6b-663a-4686-8320-df5a0836f13e - 410ca7c18e41cc4a0ae7b9bfb615bbc27355f053)

- 2026-12-04 14:58: Reuse the checked routing conversion in protected comparisons. (authoring-run/8d9f9ea3-1a82-4efc-9d56-6970ff58adf2 - f76f20ffbdbcb1d8567cfdfa300601158ee74efb)

- 2026-12-04 04:42: Keep the legacy delivery check before shutdown. (authoring-run/f14f1bda-ca7b-471f-bd5c-73dc32ff6832 - 645f15fb7aac940e796b84c6c0ed609d96cb7834)

- 2026-12-03 16:46: Check routing equivalence before stopping writers. (authoring-run/bade3596-b567-40b2-8c73-884e186a2a89 - fce5826eed04134aa78562459aac4635bbd83cdd)

- 2026-12-03 14:51: Guard separate stock Box images during fresh runtime upgrades. (authoring-run/525951e0-ced6-419e-93cd-2fb4b372ba2c - 58eee5100453fd08fa8879f56a15c659f60a80d4)

- 2026-12-03 09:15: Reject retired channel settings before ordinary upgrades. (authoring-run/7f6ba612-c0ab-4507-98c4-57820bf6dea1 - 637ad46e5547832515bdcfee75655fc424e86009)

- 2026-12-03 08:52: Clarify preflight coverage. (authoring-run/982cbec3-ada0-4eff-9c95-c230145dbe23 - 9917ec71b02a19a57a15a3bf6b236c0c8691ae55)

- 2026-12-03 08:24: History warnings. (authoring-run/9e1e91bb-bf69-4023-8722-a0f7b740ba0b - 5774ef656fc3eccc4e6da0278a9902f96c4ed930)

- 2026-12-03 02:45: Trace the legacy Proxy preflight check. (authoring-run/98a1b7bc-9d2f-4e8c-a0af-c90a13b64bd3 - c88c588767c57447709b835ca51f75927566df81)

- 2026-12-02 05:58: Recheck migration completion. (authoring-run/55e8d4e6-9798-4719-8baf-d4cee6b0a212 - 90feaddeb2acf9cd3b3bcc0e17865550ddc39d9d)

- 2026-12-02 01:18: Trace fleet read timeouts and recovery. (authoring-run/312190b3-82c8-42d6-9e6b-9e7787bbc921 - a72d6803853e6dc7467d279a24b375de99486914)

- 2026-11-30 09:00: Align OAuth refusals. (authoring-run/0e5daf41-ef87-473c-8d11-9eef3d472460 - 3f70e22c6895cab83c64ee5d3cb0e5f49bfb6e9d)

- 2026-11-30 08:55: Explain Client cleanup. (authoring-run/e74978fb-a7a8-468c-914e-a7faee96a76f - 5900d3f4b791d987cefecf649dfd26fb99aacfa6)

- 2026-11-30 06:43: Clarify image requirement. (authoring-run/90d06479-ea43-49a9-9fcf-0911ab433484 - c8e97b1409760db8c0ceb6c238c84ed19dc09981)

- 2026-11-30 05:28: Check confidential Clients. (authoring-run/8420c4ed-eed9-4d08-90fd-a02c3f3878f2 - 8a70daad6ba69c486993115183e57da48553a8fd)

- 2026-11-30 03:58: Confirm API shutdown. (authoring-run/162a1d71-293f-4beb-96b3-14cd628e128d - 139c81c2b30a4f5aa157afec986947cc7e58ec85)

- 2026-11-24 19:54: Clarify writer previews. (authoring-run/46f01900-6b22-479c-9e19-3ea5a6e7eaaa - 071f8b1ec12648ce2d755e86323cb958a3c005f5)

- 2026-11-24 11:03: Detect extra writers. (authoring-run/65f2170e-577d-4f04-84c2-0403229d45f7 - acd247bba5b03788840efc5f0d1dda7b7fe0c63d)

- 2026-11-24 03:54: Preserve writer stop evidence. (authoring-run/1c3ad59b-d58f-4d86-bdd9-767c3a9547d4 - 7f069277c2659c8f2fc5f46b702e6062a852c3b0)

- 2026-11-24 03:23: Guard separate apply. (authoring-run/12c5a182-c126-478a-a686-f210351f21be - 3ab8f42b0e1933c0d9510c3f2331d089d244ba1a)

[History](coordinated-production-upgrade/history.md)
