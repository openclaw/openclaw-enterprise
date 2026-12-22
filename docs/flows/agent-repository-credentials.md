---
created: "2026-09-18"
updated: "2026-12-21"
last_updated_session: "authoring-run/e4981697-0a02-4859-aeab-a075fd407d49"
---

# Agent repository credential flow

## Overview

OCC pins grants for OpenShell, Box and the [Prepared Git broker](#prepared-repository-sessions).
Credential Design 1.0 excludes branch protection.
[Setup](../guides/repository-credentials.md) · [Qualification](../testing/repository-credentials.md)

## Entry Points

- `apps/controller/src/console/agents/repositories.mts:createRepositoryFields`
  lists repositories.
- `packages/occ/src/agent-deployment-admission.ts:prepareGitHubRepository` resolves the Source.
- `apps/controller/src/worker.ts:ControllerWorker.prepareRevision` prepares execution.

## Flow

### TokenService Git

Every Sandbox process can use Git on managed stock Box and new OpenShell revisions.
Older OpenShell revisions retain executable restrictions.

```mermaid
graph TD
  Preview["<b>Console</b><br/>Verify App and preview accounts<br/>before saving the key"] --> Approve["<b>Installation administrator</b><br/>Approve installations, grant Namespace access<br/>and assign Client and account"]
  Approve --> Draft["Editor selects repositories"]
  Registry["Configured Git"] --> Draft
  Draft -->|None| Empty["<b>No Git binding</b><br/>Box rejects a Client ID alone"]
  Draft -->|One or more| Deploy["<b>Deploy</b><br/>Check caller, GitHub and policy"]
  Deploy --> Source["<b>TokenService Source</b><br/>Reuse or create"]
  Source --> Revision["<b>Agent revision</b><br/>Source reference and rules"]
  Revision --> Git["Worker checks access"]
  Git --> Inject["OpenShell or Box injects tokens<br/>on credential routes"]
  Revision -->|Access reduced| Remove["Worker withdraws access"]
```

Git may continue during [withdrawal](../reference/credential-sources/withdrawal.md). [OpenShell](openshell-sandbox-provisioning.md#6-withdraw-git-without-retiring-the-execution) can detach in place.
[Box](../reference/credential-sources/withdrawal.md#remove-git-write-access-from-one-strands-box-agent) requires retiring the Pod and credential copies.

### Prepared repository sessions

```mermaid
graph TD
  Console["<b>Console form</b><br/>Load Namespace choices"] --> Options["<b>Repository policy</b><br/>Refs, names, profiles"]
  Options --> API["<b>Agent API</b><br/>Recheck and save refs"]
  Options -->|Unverified authorization or discovery error| CreateBlocked["<b>Create blocked</b><br/>Retry before writes"]
  API -->|Known zero-binding rejection| OrdinaryRetry["<b>Ordinary retry</b><br/>Reuse Configuration"]
  OrdinaryRetry --> API
  API -->|Known repository-scoped rejection| FormLocked["<b>Recovery locked</b><br/>Keep Configuration ID; block retry"]
  FormLocked -->|Reload choices| Options
  Options -->|Successful reload| Reselect["<b>Reselect scope</b><br/>At least one repo and profile"]
  Reselect -->|Explicit selection| API
  Options -->|Reload denied, conflict or unavailable| FormLocked
  Options -->|Expired or obsolete view| ViewStop["<b>No current-view retry</b><br/>Sign in or ignore stale completion"]
  API --> Version["<b>Deploy</b><br/>Freeze grants and deadline"]
  Version --> Worker["<b>Claimed worker</b><br/>Recheck actor and policy"]
  Worker -->|Denied or expired| Close["<b>Cleanup</b><br/>Close exact attempts"]
  Worker -->|Native sender| Capability["<b>Check capability</b><br/>Fresh admissions only"]
  Worker -->|Active standing Git evidence missing| Observe["<b>Observe existing Harness</b><br/>No preparation or issuance"]
  Observe -->|Durable check within five seconds| Worker
  Worker -->|Repository execution cannot resume| Withdraw["<b>Withdraw Git</b><br/>New revision required"]
  Withdraw --> Close
  Capability -->|Available| Attempt["<b>Persist opening</b><br/>Before control request"]
  Capability -->|Unavailable| Blocked["<b>Block new admission</b><br/>Worker stays unready"]
  Attempt --> Service["<b>Private control</b><br/>Check bound registry grant"]
  Service --> Receipt["<b>Journal</b><br/>Commit exact admission"]
  Receipt -->|Acknowledged| New["<b>New material</b><br/>Record ID before delivery"]
  Service -->|Open session| Retained["<b>Retained material</b><br/>No bearer recovery"]
  Service -->|Lost response| Recover["<b>Recover only</b><br/>Find or fence, then close"]
  Recover -->|Never delivered or disposed| Attempt
  Recover -->|Known closing session| Wait["<b>Wait for disposal</b><br/>Retry, no remint"]
  Wait --> Worker
  Recover -->|Known session missing| Refuse["<b>Fail version</b><br/>Retain cleanup obligation"]
  New --> Compute["<b>Compute</b><br/>Validate complete set"]
  Retained --> Compute
  Compute -->|Missing retained files| Repair["<b>Repair exact subset</b><br/>Close and verify disposal"]
  Repair -->|Disposed| Compute
  Repair -->|Closing| Wait
  Repair -->|Missing| Refuse
  Refuse --> Close
  Compute --> Pod["<b>Consumer</b><br/>Matching Agent revision ID and material generation"]
  Pod --> Command["<b>Git or oce-github</b><br/>Select the repository session"]
  Command -->|Other requests| Gateway["<b>HTTPS gateway</b><br/>Exact repository/profile"]
  Command -->|Managed push with policy| PushRefs["<b>Pre-push</b><br/>Check destination refs"]
  PushRefs -->|Allowed| Gateway
  PushRefs -->|Denied| PushDenied["<b>Reject whole push</b><br/>No ref update"]
  Pod -->|Durable maintenance| Worker
  Pod -->|Stop or retire| Close
  Close -->|Unavailable or pending| Queue["<b>Durable cleanup</b><br/>Coalesce by version and purpose"]
  Queue --> Close
  Close -->|Confirmed disposal| Terminal["<b>Receipt</b><br/>Commit exact result"]
  Terminal --> Done["<b>Cleanup settled</b><br/>Retain immutable evidence"]
  Pod -->|Delete Agent| Delete["<b>Delete</b><br/>Queue cleanup and retire Compute"]
  Delete -->|Independent cleanup| Queue
  Delete -->|Runtime retired| Finalize["<b>Finalizer</b><br/>Detach and remove live rows"]

  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  classDef condition fill:#F7F1E5,stroke:#B3A078,color:#514532,stroke-width:1px
  class API,Version,Attempt,Queue,FormLocked,Receipt,Terminal state
  class Console,Options,Worker,Service,New,Retained,Compute,Pod,Command,Gateway,Close,Done,Delete,Finalize operation
  class Recover,Repair,Refuse,Wait,ViewStop,CreateBlocked,OrdinaryRetry,Reselect,PushRefs,PushDenied,Capability,Blocked condition
```

## Execution Trace

### 1. Project choices and resolve Namespace policy during Agent admission

[OCC](../../packages/occ/src/github-administration.ts) checks Installation authority.
The [GitHub integration](../../apps/controller/src/connections/github-app-discovery.ts)
verifies the App key. TokenService signs with the saved key.
[Discovery](../../packages/occ/src/github-discovery.ts) checks the account,
lists repositories and revokes its temporary token. Reopen to refresh.

`apps/controller/src/composition/live-repository-policy.ts:composeLiveRepositoryPolicy`
applies Namespace grants and [optional limits across Clients](../reference/repository-credentials/access-levels.md#optional-installation-limit-across-clients).
It reports `githubSelection.issueCreation` from the permissions in the review
hash.
[`repositoryEditor`](../../apps/controller/src/console/github-app-access.mts)
preselects Write for eligible new grants. Saving Write includes
`apiLimits.pull_requests: write` when permitted. Untouched grants retain their limits.
`repositories.mts:createRepositoryFields` offers one [Git access choice](../reference/console/repository-access.md).
`sharedWriteLimit` checks Git and PR limits; `keepSharedRead` prevents automatic
upgrades. `accessIntent` preserves per-repository grants and reviews.
Save and Clear send the saved assignment version when present.
`packages/occ/src/live-repository-policy.ts:reviewRepositoryDraft` captures the
server's assignment version before discovery.
At save, `packages/occ/src/agent-drafts.ts:prepareUpdateAgent` holds session and IAM authority.
Under the Agent lock, `packages/occ/src/repository-policy.ts:validateRepositoryClientSelection`
checks assignment authority, the prepared version and any submitted version
before applying the removal-only exception. A mismatch returns
`409 RESOURCE_CONFLICT` with `/expectedRepositoryAssignmentVersion`.
The Console offers **Reload draft** even for identical concurrent removals.
Deployment rechecks selected IDs, names and permissions even on reuse.
The [Worker](../../apps/controller/src/worker.ts) checks membership again before activation.
With OpenShell custody, the API and Worker use the [same operator identity](../reference/credential-sources/openshell.md#manage-repositories-in-the-console) to read the saved key.
On saved or observed loss, `packages/occ/src/github-withdrawal.ts:withdrawGitHubRepositoryAccess`
records [withdrawal](../reference/credential-sources/withdrawal.md) for affected queued
and active revisions. OpenShell renewal runs independently.

`listRepositoryOptions` requires Agent `create` or exact `update`.
[PAT choices](../guides/repository-credentials/repository-token.md) require exact
Source `read`. They carry a registry permission group and an effective ceiling.
The picker blocks incompatible selections. Discovery failure returns `503 REPOSITORY_OPTIONS_UNAVAILABLE`.

The editor allows 16 selections. `repositorySettings` resolves grants. PostgreSQL
checks bindings. OCC rejects `github-installation` and accepts empty drafts during
outages. After an uncertain save, reread the Agent and Configuration.

TokenService Git saves the Client and repository access. Legacy GitHub defaults
to `git-write`.

`apps/controller/src/drivers/repo/github/access/registry.ts:resolveGitHubRepositoryBinding`
requires an exact Namespace, ref and profile. The grant fingerprint covers
provider, App, installation, repository, duration, Namespace profile policy,
permissions and normalized push refs. Omitted selections persist. `[]` clears them.

<a id="2-freeze-a-deployable-revision" class="anchor-alias"></a>

### 2. Freeze a deployable version

`apps/controller/src/composition/installation-config.ts:loadInstallationConfiguration`
matches Backend and registry IDs. `packages/occ/src/repository-policy.ts:bindInstallation`
binds the policy owner. Use `built-in` repository policy or register Drivers programmatically.

`prepareGitHubRepository` skips empty selections. For PATs, omit
`githubAppClientId`. [Box](../../apps/controller/src/composition/strands-box-credential-admission.ts)
checks the model grant and accepts a versioned Console assignment.

`packages/occ/src/deployment-channels.ts:prepareDeploymentChannels` resolves PAT
delivery before channel credential validation. Deployment rechecks the Source
and grants under the Agent lock.

`packages/occ/src/repository-policy.ts:admitRepositoryCredentials` saves Driver
identity and grants, with a deadline for legacy sessions.
`validateRepositoryBrokerNetworkProxy` rejects Codex settings that block broker access.

`apps/controller/src/composition/github-repository-admission.ts:prepareGitHubRepositorySource`
reuses ready Sources for exact repository sets and reachable permissions.
`admitGitHubRepositoryCredentials` derives Git, API and credential-free
[metadata](../reference/repository-credentials/access-levels.md#public-repository-metadata)
routes from the same grants on OpenShell and managed stock Box.
Actions uses `/usr/local/bin/gh` on OpenShell and `/**` on Box.

`apps/controller/src/drivers/repo/github/access/registry.ts:githubActionsReadRequests`
adds credentialed GET run, job and artifact families per verified repository.
`githubCheckStatusReadRequests` adds `commits/**` for Checks or Commit statuses
and `check-runs/**` and `check-suites/**` for Checks; migration 0138 checks them.
`githubRepositoryWriteRequests` adds `POST`, `PATCH`, `PUT` and `DELETE` on
`issues/**` beside issue creation, and on `pulls/**` beside pull request creation,
once pull request creation and the reads cover every repository. Both Drivers guard these writes like reads. Migration 0139 checks the caller, family and routes. GitHub permissions and branch protection limit
merging, approving and deleting comments; GraphQL stays refused.
Opt-outs govern API and storage grants. `gh` follows signed
redirects; storage destinations receive no GitHub credential.
Migration [0134](../../migrations/0134_github_actions_repository_reads.sql) checks
Source authority and request scope on INSERT; withdrawal remains mutable.

OCC freezes the Source and [approved requests](../reference/repository-credentials/access-levels.md).
`stagedRepositoryAccessApproved` rechecks authority on recovery and renewal
without expanding the grants. Verify uncertain writes before retrying. On downgrade or Client switch, renewal pauses
(`git-source.delivery-recipient-warning`), queues `withdrawFinite` if missing, and
resumes after detachment. Independent per-peer refresh remains a follow-up.

Ownership changes after approval lookup return 503. Unbound deploys recheck
their Driver. Denial or changed bindings or scope block admission.

`repository.nativeSender` selects `GitHubNativeRepositorySender` for sessions and
files without an App key. The worker's prepared provider issues and holds
credentials. Cleanup uses recorded identity alone.

### 3. Record ownership before opening a session

`apps/controller/src/worker/repository-credentials.ts:RepositoryCredentialLifecycle.prepare`
rechecks actor, Namespace, Agent, revision, Driver, grant and deadline.
`GitHubNativeRepositorySender.checkAdmissionReady` checks broker capability within two seconds.
Fresh OPEN requires a prepared backend and sends `preparedOnly: true`; old parsers reject it.
Under a live claim, State locks the Namespace and Agent, rejects stopped or deleting
owners, and records cleanup identifiers and phases before Driver invocation, never bearers or files.

`apps/controller/src/backends/repository-credentials/control-client.ts:UnixRepositoryCredentialControlClient`
sends the bound request over the private socket.
`apps/controller/src/drivers/repo/github/access/warm-registry-factory.ts:createPreparedGitHubRegistryFactory`
resolves and compares the grant. The client accepts `DISPOSED` with historical
revoked or expired counts and zero outstanding obligations.
`apps/controller/src/drivers/repo/github/access/client/config.ts:encodeRepositoryCredentialSessionFiles`
encodes files. The worker records the session ID before delivery to Compute.

Open sessions yield `retained` bindings without files. `recoverOnly` fences unfinished
admissions and closes recovered sessions. Fresh material requires disposal or no recorded
session; invalidation blocks replacement. Closing raises `REPOSITORY_CLEANUP_PENDING`
within Work and revision bounds. Cleanup retries at its configured interval; other
obligations retain their code and retry at `age / 40`, capped by that interval and ten minutes.

`createControlAdmission` reserves before release.
[`RepositoryReceiptStore`](../../apps/controller/src/backends/repository-credentials/receipt-store.ts)
retains fences and disposal evidence after pruning. Transport failures prove no absence.
Unmarked v1 requests only recover or close original IDs.
`RepositoryCredentialLifecycle.verifyRelease` and
[`sessionQuery`](../../apps/controller/src/drivers/repo/github/access/prepared-repository-git.ts)
require protocol 3 and an open `git-write` session on the active revision.
Prepared Git excludes staged delivery, repository network policies and historical
protected sessions. TokenService handles Source-backed Git.

### 4. Deliver and retain one complete runtime generation

`apps/controller/src/drivers/compute/kubernetes/repository-material.ts:repositoryMaterialSpec`
validates version bindings and hashes sorted reference/session pairs.
`apps/controller/src/drivers/compute/kubernetes/repository-material-store.ts:RepositoryMaterialStore.prepare`
checks ownership, contents and deadlines before creating immutable Agent/version Secrets.
It rechecks deadlines after requests and before creation or return. Expiry leaves
Secrets for cleanup. Missing inventory fails. `RepositoryCredentialLifecycle.repair`
closes missing retained bindings and retries Compute once after confirmed disposal.

`apps/controller/src/drivers/compute/kubernetes/repository-material.ts:repositoryMaterialDeployment`
mounts sorted Secrets only in the first initializer. Session replacement causes a rollout.
`apps/controller/src/drivers/compute/kubernetes/repository-material-init.ts:REPOSITORY_MATERIAL_INIT_ENTRYPOINT`
validates the projection before writing in-memory directories (0700) and files (0600).
`REPOSITORY_NATIVE_GIT_INIT_ENTRYPOINT` mounts `/run/oce/repository-credentials`
outside the fsGroup-writable root and calls
`apps/controller/src/drivers/repo/github/access/client/native-git.ts:prepareNativeGitConfiguration`
to validate private files and write `gitconfig`. Retry removes only validated
`gitconfig`. Both initializers gate startup. Consumers get a read-only mount.
Metadata and gateway bearers stay separate.

`apps/controller/src/drivers/compute/kubernetes/index.ts:KubernetesComputeDriver.activateRevision`
replaces consumers whenever material changes, including within a version. Readiness requires
role, version, generation and current deadlines. Dedicated replacement preserves enrollment
and version-private storage.
`KubernetesComputeDriver.prepareRevision` rechecks material after plugin,
gateway and node observations; generation changes, lost readiness or expiry return incomplete.
Activation rechecks deadlines after observation.
Dedicated gateways lack repository material and repository-gateway egress.
Both consumers trust CAs through `SSL_CERT_FILE`, `GIT_SSL_CAINFO` and
`NODE_EXTRA_CA_CERTS`; overrides fail.
Compute grants consumer egress; Helm admits consumers through
[credential-sidecar ingress selectors](../reference/drivers/kubernetes-compute/networking-and-isolation.md#networking).
For [prepared native Git](../reference/repository-credentials/prepared-native-git.md),
`apps/controller/src/drivers/compute/kubernetes/repository-compute-ingress.ts:reconcilePreparedRepositoryIngress`
requires the peer’s hostname, TLS port and worker selector to match Helm’s
broker Service. System Git includes `/run/oce/repository-credentials/gitconfig`
and preserves global settings.
Compute puts the directory with `oce-github` on the command path.
`AGENT_RUNTIME_ENTRYPOINT` sets Codex's
`allow_login_shell=false` and `shell_environment_policy.set.PATH` and retains
the Pod's `NODE_EXTRA_CA_CERTS` for sandboxed commands. Model authentication
persists. Consumer material excludes App keys, JWTs, installation tokens and
the control socket. See the [networking contract](../reference/drivers/kubernetes-compute/networking-and-isolation.md#networking).
Codex checks the named profile at thread start, resume, fork and turns.

### 5. Authenticate native Git and route GitHub CLI commands

`projectGatewayRevision` disables bundled `github` for Dedicated TokenService Git.
For issue creation, pull request creation or private reads, Compute maps
`github` to `github-repository-rest` in `/usr/local/lib/oce/skills`.
Box and Gateway Pods copy skills to `/home/node/.oce/skills` so the Shell
can read the listed path. With managed credentials, Box hides unreadable
bundled skills by default (`skills.allowBundled: []`). Explicit lists win.
[Retire managed Box revisions before replacing the controller](../guides/integrations/build-strands-box-companion.md#upgrade-or-roll-back-the-image-pair).
Codex calls `skills_read`. The binding supplies the placeholder.

Configuration routes canonical HTTPS hosts to the Gateway. The helper checks
host, path, generation and deadline before returning a bearer.
[`OCE_REPOSITORY_REF`](../reference/repository-credentials.md#client-routing-and-limits) selects bindings.
`pushRefAllowlist` selects [image-owned hooks](../reference/repository-credentials/push-ref-guardrail.md).
`scripts/build-repository-credentials.ts:stage` builds launchers that resolve
dispatcher URLs through symlinks and relocations.
`apps/controller/src/drivers/repo/github/access/client/hook-dispatch.ts:checkPush`
rejects disallowed refs before updates and forwards arguments and input to common-directory hooks.

For prepared drafts, the Agent runs
[`oce-github pr-create --draft`](../../apps/controller/src/drivers/repo/github/access/client/draft-pr.ts).
The [broker](repository-credentials.md#4-reserve-acquire-and-dispatch) checks head,
base and draft permission. Prepared sessions leave `/usr/local/bin/gh` unchanged
for Source-backed requests.

### 6. Maintain, recover and retire ownership

For Strands Box, [Credential Proxy](../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts)
rechecks authority, reads the revision’s refresh Secret and resolves the token on
each write attempt. Authorized writes can finish during withdrawal.

[`credsd`](../../deploy/runtime/strands-box/stock-credsd.mjs)
rereads each token on demand. Git and draft lookups share per-Source history.
Before the first observed rotation, missing or malformed entries can use the
unexpired startup token. Afterwards, missing, malformed, expired or superseded
entries and shorter current-version expiries fail with `REAUTH_REQUIRED`.
`credsd` cannot order unseen versions. Stop retires the Pod and copies.
Cached tokens can work until expiry or revocation.

Maintenance uses 30 seconds, the sender interval or shorter Compute interval. Restart invalidates missing sessions without reminting.
[Prepared custody](../../apps/controller/src/drivers/repo/github/access/prepared-postgres.ts)
erases standing tokens after verified expiry plus skew; uncertain revocations remain unresolved.

[Standing admission](../../packages/occ/src/repository-policy.ts) requires permission and current scope.
[Reconciliation](../../apps/controller/src/worker/repository-credentials.ts) retains the bound Installation policy or unbound Repo Driver; conflicts prevent startup.
Under Namespace/Agent locks, [eligibility](../../packages/occ/src/repository-approval.ts) rejects withdrawal or scope changes with `REPOSITORY_STANDING_POLICY_CHANGED` before release.
[The GitHub registry](../../apps/controller/src/drivers/repo/github/access/registry.ts) fingerprints the exact permissions and repository identity. Issuance and delivery recheck opt-ins and the grant. Standing delivery requires one binding.
`ControllerWorker.assertRepositoryGitMaterial` awaits committed tokens after activation.
Quarantine/timeout fails deployment. For existing Agents, `continueRevisionWithoutGit`
atomically records `REPOSITORY_GIT_TOKEN_QUARANTINED` or `REPOSITORY_GIT_TOKEN_PENDING`
and maintenance, or retires the version ([first-token handling](../reference/repository-credentials/prepared-native-git.md#deployment-and-the-first-token)).

Missing standing evidence closes Git. Within five seconds, the worker rechecks model authority, withdrawal, stop and replacement without preparation or activation ([test](../../tests/integration/postgres-standing-session-worker.test.ts)).

`apps/controller/src/worker.ts:ControllerWorker.processRepositoryCleanup` consumes
owner-bound Work without admission or delivery. Terminal Work closes attempts and calls `stopRevision`, preserving replacements. Compute mismatch or stop failure retries. Completion requires disposal and retirement; missing sessions prove neither. Attempts survive deletion.

`ControllerWorker.withdrawExpiredRepositoryAccess` retires the original version for IAM
refusal, confirmed actor or Agent-principal absence, required model-source withdrawal,
or unsupported Git withdrawal. Model withdrawal precedes Gateway readiness.
Failed reads stay pending unless independent facts prove authority loss. Optional withdrawals cannot justify retirement. `recoverPendingCredentialWithdrawals` recovers exhausted original/companion work, preserving manual-replay holds.
See [tests](../../tests/integration/postgres-standing-expiry-authority.test.ts).

`updateAgent` commits finite removal under Namespace/Agent locks through `withdrawFinite` (including staged GitHub App downgrades and Client changes): irreversible closure and cleanup with original deployment authority. The [guard](../../migrations/0074_finite_repository_session_withdrawal.sql) rejects sessions. Re-add, Stop supersession and stale-lease transfer cannot restore Git. Pending or denied Stop permits Git detachment, not retirement or running maintenance. Cleanup waits for running intent; authority loss, replacement and terminal retirement win.

`PostgresWorkQueue.repositoryExpiryState` prioritizes retirement.
`completeActivatedRevision` supervises pending removal. `REPOSITORY_ACCESS_WITHDRAWN`
records withdrawal. OpenShell can remove the binding’s Git and publication rules.

`ControllerWorker.processAgentDeletion` retires Compute and queues version-keyed
cleanup without waiting for sessions. `PostgresWorkQueue.completeAgentDeletion`
calls `occ.finalize_agent_deletion_result` to detach attempts and delete live rows
atomically. [Audit delivery](audit-ledger.md) follows confirmed commit. Unresolved provisioning
defers completion without consuming retries.

Compute waits for owned Pods to stop and retains Secrets used by Pods or current
Deployments. Deletion checks ownership, UID and, for Routes and Deployments,
`resourceVersion`. Stop preserves newer resources. Cleanup retries partial failures.
Restart cannot prove revocation.

`github/actions-downloads.ts` declares storage patterns. Worker recovery uses
`sandboxNetworkGrantsWithinCeiling` to retain saved exact hosts. See
[destination scope and ownership limits](../reference/repository-credentials/access-levels.md#github-actions-download-egress).

## Debugging and Verification

The [installation check](../snippets/openshell-quickstart/verify-github-installation.mts)
verifies TLS before a signed, bodyless GET. It checks IDs, rejects replies above
65,536 bytes and reports only status and connection diagnostics.

Before retry, check registry identity, expiry and `activeRevisionId`
(`occ agent get AGENT_ID --output json`). `processRepositoryCleanup`
logs one `worker.repository-cleanup-warning` with `cause` per worker.

`repository-not-admitted` identifies unselected targets; `name-one-repository-target`
and `name-one-repository-ref` require explicit selection. Inspect metadata
and Pod generation without printing credentials.

## Related docs

- [Repository credential reference](../reference/repository-credentials.md)
- [Install repository access](../guides/repository-credentials/installation.md)
- [Controller worker lifecycle](controller-worker.md)
- [Credential service execution](repository-credentials.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-21 22:30: Trace the Write default. (authoring-run/e4981697-0a02-4859-aeab-a075fd407d49 - 5eb61dde2a3c822c9ac27aaa9473860dfc9b0a64)

- 2026-12-21 16:35: Trace picker checks for configured PAT selections. (authoring-run/5b18ffd9-f21d-4a0e-bf5a-91cbc3bdf968 - 4c78cc4f00)

- 2026-12-21 15:30: Trace PAT delivery in channel preflight. (authoring-run/9835ec89-e189-4053-a609-1703f8f78f86 - 2d0ee0282949761e53f88a7f065c030c8f5c07fa)

- 2026-12-16 00:21: Check the deployed credentials and repository policy for prepared Git. (authoring-run/90742a0c-83ff-45c0-bf50-0488906ae75c - 3115e35ba8476b7b49a147e0fe13b4b6a1fe61d9)

- 2026-12-15 22:55: Trace managed Git access with native request checks. (authoring-run/a075746a-72dd-488f-a764-4deb0b43e237 - 8e06d5ad9120e99ed47ac5a87894e5182d0ea842)

- 2026-12-15 01:03: Flag the managed delivery block. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - 1f91cb88bb9121a7616874b1a003a5dbb52f5d95)
- 2026-12-15 00:32: Trace shared GitHub admission and metadata access. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - a31e11ea27c13d91d92e28043505f3c382ba7406)
- 2026-12-15 00:23: Use one Console Git access choice for selected repositories. (authoring-run/a77e66ac-208d-4d99-aab3-6cda4b41b8f3 - 0b9b1f0b6e94bb97ee81663ea174a555a0870bed)

- 2026-12-14 12:22: Restrict prepared Git to native sessions. (authoring-run/87a4d8e9-0945-4eaa-889e-9e3df9523f2d - 50a8b078fc)

- 2026-12-09 16:27: Clarify defaults for new selections. (authoring-run/9f84640b-92f5-4389-a242-7f858a86deff - e42003db0ea4d269b72e21c0a65f751cbc4ab07b)

[Earlier changes](agent-repository-credentials/history.md)
