---
created: "2026-09-18"
updated: "2026-12-04"
last_updated_session: "authoring-run/4b6c775d-94c8-409b-8f33-f5d56b2e8ea2"
---

# Agent repository credential flow

## Overview

OCC freezes approved grants at deployment. The Worker delivers and withdraws access. GitHub enforces branch rules.

## Entry Points

- `apps/controller/src/console/agents/repositories.mts:createRepositoryFields`
  renders approved choices.
- `packages/occ/src/agent-deployment-admission.ts:prepareGitHubRepository` resolves the Source.
- `apps/controller/src/worker.ts:ControllerWorker.prepareRevision` starts runtime preparation.

## Flow

### TokenService Git

```mermaid
---
config:
  htmlLabels: true
---
flowchart TB
  Preview["<b>Verify App</b><br/>List accounts before storage"] --> Approve["<b>Administrator</b><br/>Approve accounts and assign access"]
  Approve --> Draft["<b>Agent editor</b><br/>Choose eligible repositories"]
  Draft --> Deploy["<b>Deploy</b><br/>Check caller, GitHub and policy"]
  Deploy --> Source["<b>TokenService Source</b><br/>Reuse or mint"]
  Source --> Revision["<b>Agent revision</b><br/>Source and exact request rules"]
  Revision --> Proxy["<b>Credential Proxy</b><br/>Worker checks access"]
  Proxy --> Git["<b>OpenShell</b><br/>Injects on admitted Git or publication routes"]

  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A,stroke-width:1px
  classDef operation fill:#EBF3F0,stroke:#7F9D93,color:#2B4038,stroke-width:1px
  Loss["<b>Access reduced</b><br/>Saved locally or confirmed at GitHub"] --> Remove["<b>Worker</b><br/>Withdraw affected revisions"]
  Revision -.-> Remove

  class Draft,Revision,Loss state
  class Preview,Approve,Deploy,Source,Proxy,Git,Remove operation
```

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
  Worker -->|Protected Driver| Protected["<b>OCC finite session</b><br/>Prepare and install through Driver"]
  Protected --> Compute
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
  Pod --> Command["<b>Git or gh command</b><br/>Pin target and session"]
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
Token permissions must match. Before discovery,
`packages/occ/src/live-repository-policy.ts:reviewRepositoryDraft` captures the Agent's
assignment version. `packages/occ/src/agent-drafts.ts:prepareUpdateAgent` holds session and IAM
authority and compares the version under the Agent lock. A mismatch returns
`409 RESOURCE_CONFLICT` without saving the selection.
Deployment rechecks IDs, names and permissions on every attempt.
The [Worker](../../apps/controller/src/worker.ts) rechecks membership before activation.
OpenShell custody requires [Worker operator access](../reference/credential-sources/openshell.md#github-app-custody).
`packages/occ/src/github-withdrawal.ts:withdrawGitHubRepositoryAccess` records [withdrawal](../reference/credential-sources/withdrawal.md)
for affected queued and active revisions after saved or observed access loss.
OpenShell renews independently.

For configured Git, `listRepositoryOptions` checks Namespace Agent `create` or
exact Agent `update` before reading a supported Compute catalog. Installation admins see limits.
`meta.notConfigured` signals no selection. Discovery failure returns `503 REPOSITORY_OPTIONS_UNAVAILABLE`.

The editor allows 16 selections. `repositorySettings` resolves explicit and inherited grants.
PostgreSQL checks bindings. Outages allow empty drafts. After an uncertain save,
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
The configuration file selects `repository` with `built-in` policy. Drivers
can also register programmatically.

`packages/occ/src/repository-policy.ts:admitRepositoryCredentials` saves the Driver
identity and grants. Legacy sessions include the configured deadline.
`validateRepositoryBrokerNetworkProxy` rejects Codex settings that block the broker.

`apps/controller/src/composition/openshell-credential-admission.ts:prepareOpenShellRepositorySource`
reuses a ready GitHub App Source only for an exact repository set; issuance drops
unreachable permissions. `admitOpenShellRepositoryCredentials` adds `gh` PR access for
[eligible Write targets](../reference/repository-credentials/access-levels.md#pull-request-creation)
when the Agent reads every Source repo. OCC freezes Source and rules; Worker and Proxy
enforce them. OCC renewal rechecks attached recipients' saved access (`resolveGitHubAdmittedRepository`)
and withdrawals fail-closed: on downgrade or Client switch, renewal pauses
(`git-source.delivery-recipient-warning`), queues `withdrawFinite` if missing, and
resumes after detachment (independent per-peer refresh is tracked as a follow-up).

Ownership changes after approval lookup return 503. Unbound deploys recheck
their Driver. Denial or changed bindings or scope block admission.

The installed Sandbox and Credential Proxy serve finite `repository.preparedGitHub`
sessions without a native sender, control socket, broker CA or files.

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
require protocol 3 with `preparedOnly` for native release. Protected protocol 2
selection checks reduction v2, admission v7, installed plan, recipient, approval and lifetime.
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
Embedded `repositoryNativeConfiguration` puts the `gh` router first in
`tools.exec.pathPrepend`. `AGENT_RUNTIME_ENTRYPOINT` sets Codex's
`allow_login_shell=false` and `shell_environment_policy.set.PATH` and retains
the Pod's `NODE_EXTRA_CA_CERTS` for sandboxed commands. Model authentication
persists. Consumer material excludes App keys, JWTs, installation tokens and
the control socket. See the [networking contract](../reference/drivers/kubernetes-compute/networking-and-isolation.md#networking).
Codex checks the named profile at thread start, resume, fork and turns.

### 5. Authenticate native Git and route GitHub CLI commands

`projectGatewayRevision` disables bundled `github` for Dedicated TokenService Git.
With PR authority, Compute loads `github-repository-rest` from
`/usr/local/lib/oce/skills` and remaps `github` selections. Both Harnesses use the
catalog. Codex calls `skills_read`. The binding supplies the placeholder.
Dedicated Codex with a legacy, non-prepared Repository grant uses this skill with
existing limits.
A retained revision with the skill keeps its ConfigMap.

Configuration routes canonical HTTPS hosts to the Gateway. The helper checks
host, path, generation and deadline before returning a bearer.
`OCE_REPOSITORY_REF` selects bindings. See [routing limits](../reference/repository-credentials.md#client-routing-and-limits).
`pushRefAllowlist` selects image-owned hooks. `scripts/build-repository-credentials.ts:stage`
builds launchers that resolve dispatcher URLs through symlinks and relocations.
`apps/controller/src/drivers/repo/github/access/client/hook-dispatch.ts:checkPush`
rejects disallowed refs before updates and forwards arguments and input to
common-directory hooks. See [hook limits](../reference/repository-credentials/push-ref-guardrail.md).

`apps/controller/src/drivers/repo/github/access/client/router.ts:routeRepositoryClient`
routes `gh` by target or effective remote, pins generation, ref and session,
selects private configuration and preserves HOME and shared selection.

OpenShell's
`apps/controller/src/drivers/repo/github/access/routes/request-selection.ts:requestHead`
accepts [CLI metadata](../reference/repository-credentials/protected-openshell-git.md#use-the-admitted-repository).
`git-write` `draftScope` excludes the timezone header.
`installationApiOperation` admits `gh auth status` API-root reads under current
GitHub API grants. The grant owner authorizes signed requests.
`apps/controller/src/drivers/repo/github/access/protected-requests.ts:validGitHubRequestBinding`
uses `normalizePushRefAllowlist` for Git-only policies, including terminal `/*`.
Draft heads require concrete refs. Receive-pack rejects disallowed refs before approval.
[Access levels](../reference/repository-credentials/access-levels.md) define the grants.

See the [service exchange flow](repository-credentials.md#4-reserve-acquire-and-dispatch).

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

The [worker](../../apps/controller/src/worker.mjs) [binds](../../apps/controller/src/composition/repository-credentials/transport.ts)
`ProtectedRepositoryGitAuthority` with matching Drivers. `OpenShellGitRuntime.start`
reserves one instance before installing worker dependencies. Failed setup permits retry.
Close is terminal. Serial `reconcile` uses a 25-second timeout and one-second interval.
Close aborts and joins. Readback cannot restore authority.

[The gRPC client](../../apps/controller/src/backends/openshell/gateway-client.ts) verifies profile identity before treating omitted endpoint/credential lists as empty.
[Withdrawal](../../apps/controller/src/drivers/egress-proxy/openshell-git-installation.ts) accepts files-only profiles, refusing missing, mismatched or Git-overlapping profiles.

Maintenance uses 30 seconds, the sender interval or shorter Compute interval. Restart invalidates missing sessions without reminting.
[Prepared custody](../../apps/controller/src/drivers/repo/github/access/prepared-postgres.ts)
erases standing tokens after verified expiry plus skew; uncertain revocations remain unresolved.

[Standing admission](../../packages/occ/src/repository-policy.ts) requires permission and current scope.
[Reconciliation](../../apps/controller/src/worker/repository-credentials.ts) retains the bound Installation policy or unbound Repo Driver; conflicts prevent startup.
Under Namespace/Agent locks, [eligibility](../../packages/occ/src/repository-approval.ts) rejects withdrawal or scope changes with `REPOSITORY_STANDING_POLICY_CHANGED` before release.
[GitHub](../../apps/controller/src/drivers/repo/github/access/registry.ts) fingerprints exact permissions and repository identity, narrowing native Git tokens to effective Agent grants. Issuance/delivery recheck opt-ins; standing delivery requires one binding.
After hook acknowledgement, the [observer](../../apps/controller/src/drivers/egress-proxy/openshell-git-installation.ts)
rechecks renewal policy and recipient. It refuses expiry, unacknowledged launches and observed-only previews.
[Cold verification](../../apps/controller/src/drivers/egress-proxy/openshell-git-runtime.ts) and
[predecessor observation](../../apps/controller/src/drivers/egress-proxy/openshell-expired-git.ts)
confirm expired launch identity through fresh Sandbox and main-process readback.
[Freshness limits](../reference/repository-credentials/protected-openshell-git.md#route-state-restarts-and-recovery)
govern subtraction and succession. Installation and post-detach completion require ready credentials.

`ControllerWorker.assertRepositoryGitMaterial` awaits committed tokens after activation.
Quarantine/timeout fails deployment. For existing Agents, `continueRevisionWithoutGit`
atomically records `REPOSITORY_GIT_TOKEN_QUARANTINED` or `REPOSITORY_GIT_TOKEN_PENDING`
and maintenance, or retires the version ([first-token handling](../reference/repository-credentials/prepared-native-git.md#deployment-and-the-first-token)).

Missing standing evidence closes Git. Within five seconds, the worker rechecks model authority, withdrawal, stop and replacement without preparation or activation ([test](../../tests/integration/postgres-standing-session-worker.test.ts)).

`OpenShellGitRuntime.repositoryWorkerRestartDisposition` reports supported
held/preview execution `original-worker-required`; unsupported legacy routes `unknown`.
[Preflight](coordinated-production-upgrade.md#1-prepare-the-candidate) cannot authorize execution.

`OpenShellGitRuntime.verifyExecution` reports `RepositoryExecutionRequiresRedeployError`
when persisted v5 owner, binding and stable fence prove non-adoptable replacement. `ControllerWorker.completeStandingRepositoryWithdrawal` rechecks
ownership, closes sessions and queues withdrawal atomically.
Work records `REPOSITORY_EXECUTION_REDEPLOY_REQUIRED`; `getDeploymentStatus` projects
`repositoryAccess`, preserving history ([regression](../../tests/integration/postgres-openshell-standing-git-transfer.test.ts)).

`apps/controller/src/worker.ts:ControllerWorker.processRepositoryCleanup` consumes
owner-bound Work without admission or delivery. Terminal Work closes attempts and calls `stopRevision`, preserving replacements. Compute mismatch or stop failure retries. Completion requires disposal and retirement; missing sessions prove neither. Attempts survive deletion.

`ControllerWorker.withdrawExpiredRepositoryAccess` retires the original version for IAM
refusal, confirmed actor or Agent-principal absence, required model-source withdrawal,
or unsupported Git withdrawal. Model withdrawal precedes Gateway readiness.
Failed reads stay pending unless independent facts prove authority loss. Optional withdrawals cannot justify retirement. `recoverPendingCredentialWithdrawals` recovers exhausted original/companion work, preserving manual-replay holds.
See [tests](../../tests/integration/postgres-standing-expiry-authority.test.ts).

`updateAgent` commits finite removal under Namespace/Agent locks through `withdrawFinite` (including staged GitHub App downgrades and Client changes): irreversible closure and cleanup with original deployment authority. The [guard](../../migrations/0074_finite_repository_session_withdrawal.sql) rejects sessions. Re-add, Stop supersession and stale-lease transfer cannot restore Git. Pending or denied Stop permits Git detachment, not retirement or running maintenance. Cleanup waits for running intent; authority loss, replacement and terminal retirement win.

`PostgresWorkQueue.repositoryExpiryState` prioritizes retirement. `completeActivatedRevision` preserves active removal supervision; `REPOSITORY_ACCESS_WITHDRAWN` is not activation proof. `PostgresOpenShellGitRouteStore.adopt` blocks removed Git. Its `expire` and V2 `reduceCredentialPolicy` require committed finite removal while stopped. Stopped maintenance defers its claim. Git cleanup may observe pending source effects without replay or completing source withdrawal, then awaits detachment. Other withdrawals remain running-only.

`ControllerWorker.processAgentDeletion` retires Compute and queues version-keyed cleanup
without waiting for sessions. `PostgresWorkQueue.completeAgentDeletion`
calls `occ.finalize_agent_deletion` to atomically detach attempts, delete live rows and audit.
Unresolved provisioning defers completion without consuming retries.

Compute waits for owned Pods to stop and preserves Secrets used by Pods or current Deployments.
Deletion checks ownership and UID. Routes and Deployments also require `resourceVersion`.
Stop preserves newer resources. Cleanup retries partial failure. Service restart gives no revocation evidence.

## Debugging and Verification

The [installation check](../snippets/openshell-quickstart/verify-github-installation.mts)
verifies TLS before a signed, bodyless GET. It checks IDs, rejects replies above
65,536 bytes and reports only status and connection diagnostics.

Read `activeRevisionId` with `occ agent get AGENT_ID --output json`.
Check registry identity and expiry before retry. `processRepositoryCleanup`
logs one `worker.repository-cleanup-warning` with `cause` per worker.

`repository-not-admitted` identifies unselected targets; `name-one-repository-target`
and `name-one-repository-ref` require explicit selection. Inspect metadata
and Pod generation without printing credentials.

See [repository credential tests](../testing/repository-credentials.md).

## Related docs

- [Repository credential reference](../reference/repository-credentials.md)
- [Install repository access](../guides/repository-credentials/installation.md)
- [Create and use a repository Agent](../guides/repository-credentials.md)
- [Controller worker lifecycle](controller-worker.md)
- [Credential service execution](repository-credentials.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04 03:11: Document stale repository saves. (authoring-run/4b6c775d-94c8-409b-8f33-f5d56b2e8ea2 - 290603ff96cd4b8e447a75fba992a52928996b61)
- 2026-12-04 03:43: Trace GitHub discovery, approval and withdrawal. (authoring-run/92fb68dd-6e5e-4bf4-b709-ec8539989f30 - f74206a1738b52baa8e0db1eddb8ffd8d1927141)

- 2026-12-03 00:06: Trace Box Git rotation, conflict retries and observed-version limits. (authoring-run/5e09a76a-77b7-434a-8ac2-8c4afe72e102 - df96cd9cae0f7573f404cbcadf24945373156e33)

- 2026-12-01 02:27: Withdraw staged GitHub App access on downgrade or Client change, reuse only exact-set Sources, and recheck saved access at renewal. (authoring-run/2a01d657-6779-4c8c-a207-2b9d411282b3 - cbb614f1f3426efb9f59836c25d2d91fece877f5)

[Earlier changes](agent-repository-credentials/history.md)
