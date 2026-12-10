---
created: "2026-09-18"
updated: "2026-12-09"
last_updated_session: "authoring-run/9f84640b-92f5-4389-a242-7f858a86deff"
---

# Agent repository credential flow

## Overview

OCC pins grants at deployment. OpenShell and Box enforce Source-backed access.
[Prepared Git](#prepared-repository-sessions) uses a broker.
Credential Design 1.0 excludes branch protection.
[Setup](../guides/repository-credentials.md) · [Qualification](../testing/repository-credentials.md)

## Entry Points

- `apps/controller/src/console/agents/repositories.mts:createRepositoryFields`
  lists repositories.
- `packages/occ/src/agent-deployment-admission.ts:prepareGitHubRepository` resolves the Source.
- `apps/controller/src/worker.ts:ControllerWorker.prepareRevision` prepares execution.

## Flow

### TokenService Git

Box and new OpenShell revisions admit Git routes for every Sandbox process.
Older OpenShell revisions retain executable restrictions.

```mermaid
graph TD
  Preview["<b>Console</b><br/>Verify App and preview accounts<br/>before saving the key"] --> Approve["<b>Installation administrator</b><br/>Approve installations<br/>and grant Namespace access"]
  Approve --> Draft["Agent editor assigns a granted account<br/>and selects repositories"]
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
New [selections](../reference/console/repository-access.md) default to Write when allowed, otherwise Read.
The Console and OCC require matching token permissions.
If preflight finds a changed assignment, the Console offers **Reload draft**.
Otherwise Save and Clear send the saved version. Unassigned Agents have none.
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

For configured Git, `listRepositoryOptions` checks Namespace Agent `create` or
exact Agent `update` before reading a supported Compute catalog. Installation admins see limits.
`meta.notConfigured` signals no selection. Discovery failure returns `503 REPOSITORY_OPTIONS_UNAVAILABLE`.

The editor allows 16 selections. `repositorySettings` resolves explicit and inherited grants.
PostgreSQL checks bindings. OCC refuses the retired `github-installation` profile. Outages allow empty drafts. After an uncertain save,
reread the Agent and Configuration.

Requests carry refs and optional profiles. TokenService Git saves the Client and
per-repository access. Legacy GitHub defaults to `git-write`.

`apps/controller/src/drivers/repo/github/access/registry.ts:resolveGitHubRepositoryBinding`
requires an exact Namespace/ref/profile. Each binding’s grant fingerprint covers provider, App, installation, repository, duration, full
Namespace profile policy, exact permissions and optional normalized push-ref
allowlist. Omitted selections persist. `[]` clears them.

<a id="2-freeze-a-deployable-revision" class="anchor-alias"></a>

### 2. Freeze a deployable version

`apps/controller/src/composition/installation-config.ts:loadInstallationConfiguration`
matches GitHub Backend and registry IDs and freezes the policy owner.
`packages/occ/src/repository-policy.ts:bindInstallation` binds that owner.
Configure `repository` with `built-in` policy or register Drivers programmatically.

With no selections, `prepareGitHubRepository` skips GitHub.
[Box](../../apps/controller/src/composition/strands-box-credential-admission.ts)
checks the model grant and accepts a versioned Console assignment.
With a configured registry, omit `githubAppClientId`.

`packages/occ/src/repository-policy.ts:admitRepositoryCredentials` saves the Driver
identity and grants. Legacy sessions include the configured deadline.
`validateRepositoryBrokerNetworkProxy` rejects Codex settings that block the broker.

`apps/controller/src/composition/github-repository-admission.ts:prepareGitHubRepositorySource`
reuses ready Sources for exact repository sets and reachable permissions. `admitGitHubRepositoryCredentials` owns shared eligibility and GitHub
request assembly for OpenShell and Box. Driver helpers select executable or
whole-Agent subjects, API availability, egress mode and admission-only opt-outs.
Native compilers retain enforcement and withdrawal.

`apps/controller/src/drivers/repo/github/access/registry.ts:githubActionsReadRequests`
adds credentialed GET run, job and artifact families per verified repository.
Opt-outs govern API and storage grants. `gh` follows signed
redirects; storage destinations receive no GitHub credential.
Migration [0134](../../migrations/0134_github_actions_repository_reads.sql) checks
Source authority and request scope on INSERT; withdrawal remains mutable.

The [access-level reference](../reference/repository-credentials/access-levels.md)
owns publication, issue, read and download conditions. OCC freezes Source and
requests. Worker and token delivery recheck authority through this function
without expanding saved requests. Verify uncertain writes before
retrying. On downgrade or Client switch, renewal pauses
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
`apps/controller/src/backends/repository-credentials/receipt-store.ts:RepositoryReceiptStore`
retains fences and original-broker disposal evidence after pruning; transport failure proves no absence.
Unmarked v1 requests only recover or close original IDs.
`RepositoryCredentialLifecycle.verifyRelease` and
`apps/controller/src/drivers/repo/github/access/prepared-repository-git.ts:sessionQuery`
require protocol 3 with `preparedOnly` for native release.
A different selected Git Driver can prepare after a disposed standing predecessor
passes both bounds. `sessionQuery` checks immutable admission and preserves prior custody.

`apps/controller/src/drivers/repo/access/protected-repository-git-installation.ts:selectedRepositoryGrantSql`
shares per-member selection, Driver and expiry checks between production and
withdrawal. Frozen identities reject session replacement. Transaction locks remain.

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
checks authority and reads the revision's refresh Secret before resolving the
Source token. On a write conflict it repeats all three steps. An authorized
write can finish after withdrawal starts.

When Box asks [`credsd`](../../deploy/runtime/strands-box/stock-credsd.mjs)
for a token, the process rereads the projection. Git and draft lookups share
its per-Source history. Until this process observes a rotation, a missing or
malformed entry can fall back to the unexpired startup token. Once it observes
one, it refuses missing, malformed, expired or superseded entries and shorter
expiries for the current version (`REAUTH_REQUIRED`). It cannot order unseen
versions. Stop retires the Pod and its copies. Cached tokens can work until
expiry or provider revocation.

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

- 2026-12-09 16:27: Clarify defaults for new selections. (authoring-run/9f84640b-92f5-4389-a242-7f858a86deff - e42003db0ea4d269b72e21c0a65f751cbc4ab07b)
- 2026-12-07 22:53: Trace scoped Actions API admission and credential-free redirect downloads. (authoring-run/e2ac78c9-35ef-4fa7-92ec-bd588f840a63 - 5c41120ad24534abe0b1876ff70caaee45dba927)

- 2026-12-07 17:12: Trace Driver wildcard admission and retention of saved exact grants. (authoring-run/567d6ca4-7f2f-48e5-8b97-3147527d8f18 - c9ae3a74883de99f8cd442c40d1fb2c42c981bca)

- 2026-12-07 23:57: Consolidate GitHub admission and preserve Driver-specific request scopes. (authoring-run/eff5aef4-4ca0-4db9-bb99-ed5941b4f42f - 45525d29fc49348e8aa97db2f76f121643baaaae)
- 2026-12-07 10:54: Combine Box skills and audit delivery. (authoring-run/b635de85-6cfe-4393-829e-159ee9203894 - cdd35464bea8a37cd46a8f4bcd591edee6535bac)
- 2026-12-07 10:50: Record the managed Box skill default. (authoring-run/d800ee49-55bc-4316-9ac5-c056808cb602 - d9d60aae1ecc605cc4bb458f97345f0f89b15ca6)
- 2026-12-07 10:43: Retain Box skill setup and retirement instructions. (authoring-run/f8f3ad87-cbf8-4843-a4c0-8429370d9af4 - 5c2d2c0775f95ae40cae5c82307446bcb4324062)
- 2026-12-07 09:01: Distinguish unassigned Agents from saved accounts. (authoring-run/ae17c483-ed71-491a-92cf-52e3ff268d7b - aeff3bab7164521509f3bab0833aab2da86b3f78)
- 2026-12-07 00:54: Clarify empty Box selections. (authoring-run/1d03bb65-91cd-430c-aa24-d08c057763a9 - 80f3cc8100da223d25944c299bdecf6d0a0bc43a)
- 2026-12-07 00:28: Distinguish committed state from audit delivery. (authoring-run/1d266680-91a0-4b02-a93c-7a4a096b9667 - cf490a33a3b7180c26405b502675792a6f4972b2)
- 2026-12-07 00:12: Trace Box skill copies. (authoring-run/304fd23c-463b-4e60-8f98-80d6b6ef33f5 - 2c53f2c50030ecd2a54e8f5594923bec56e2d9d1)
- 2026-12-07 00:08: Allow model-only Box deployment with an assigned account. (authoring-run/52d23fc8-f90c-4337-b403-8423a5650b5a - 3e69d41fcbf50e6265c2a3636c125a79b32b04ca)

[Earlier changes](agent-repository-credentials/history.md)
