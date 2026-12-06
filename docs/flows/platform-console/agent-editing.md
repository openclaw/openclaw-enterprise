---
created: 2026-09-09
updated: 2026-12-06
last_updated_session: authoring-run/96355076-a31a-4616-bf03-4c1f44745e67
---

# Console Agent editing and runtime requests

## Overview

Related flows: [parent](../platform-console.md),
[workspace files](agent-workspace-files.md), [stop and deletion](agent-stop-and-deletion.md).

## Entry Points

- `apps/controller/src/console/agents/detail.mts:renderAgentDetail` loads Agent detail and actions.
- `apps/controller/src/console/agents/credentials.mts:createChannelCredentialsPanel` saves channel Source bindings.
- `packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment` admits first deployment after setup.
- Actions require exact-resource permission.

## Flow

```mermaid
graph TD
  subgraph Browser["Browser"]
    A["Read Agent or version"] -->|readable settings| B["Open detail action"]
    A -->|unreadable settings| AE["Show metadata and read error"]
    AE -->|refresh, retry or browse versions| A
    B --> C["Edit draft or save credential bindings"]
    B --> P["Edit Agent plugin selections"]
    B --> Q["Deploy saved draft"]
    B --> D["Read or write workspace files (workspace files trace)"]
    B --> E["Confirm Agent deletion (stop and deletion trace)"]
    B --> S["Confirm Agent stop (stop and deletion trace)"]
  end
  subgraph API["Controller API"]
    C --> F["Authorize exact request"]
    P --> PA["PATCH exact Agent plugin map"]
    PA --> F
    Q --> Y["Authorize and check deployment"]
    Y -->|missing, no earlier version| Z["Compute creates Agent-owned credentials"]
    Y -->|stored or not required| R["Admit immutable version"]
    Z -->|stored| R
    Z -->|failed or uncertain| N["Show recovery; create no version"]
    Y -->|missing after earlier version| N
    F -->|authentication saved| V["Confirm exact credential grant"]
    V -->|confirmed| W["Reload saved draft"]
    V -->|denied or interrupted| X["Show partial save and grant-only retry"]
    X -->|binding unchanged| V
  end
```

## Execution Trace

<a id="4-render-draft-revision-or-channels" class="anchor-alias"></a>

### 4. Render draft, version, or channels

`apps/controller/src/console/agents/detail.mts:renderAgentDetail`

`loadDetails` settles history/snapshot independently. History errors warn beside readable drafts
and block Deploy. `snapshotErrorPanel` hides drafts on Configuration refusal; `401` returns to sign-in.

Browsing: `packages/occ/src/agent-queries.ts:listAgents`, `listRevisions`,
`getAgentForBrowsing`, `getRevisionForBrowsing`.
`packages/occ/src/state/postgres-state.ts:browseSavedConfiguration` returns metadata and
`configurationReadError` on decode failure; operational reads stay strict. Unreadable drafts
block editing/deployment. **Selected for service** uses `activeRevisionId`; **Viewing version**
switches `revision=draft`/`revision=<id>` without activation. Configuration `read` opens
**Draft credentials**/**Draft repositories** without copying snapshots. **Load older versions**
keeps the selection. If the last page removes the focused button, focus returns to
the picker. If history identifies the linked version after a denied read, the
alert directs the reader to **Refresh** to check access again.
`deploymentStatus`/`deploymentErrorCode` mark reload failures except superseded/stopped versions.

`agents/deployment-evidence.mts` renders activity, records, and diagnostics. Open panels hold
height; `console.css` anchors the record. Queued replies respect folds; failures show recovery, and transient errors offer Retry. Completion folds after `FIRST_ACTIVITY_WAIT_MS` except for cleanup, warnings,
repository access, or overview errors.

**Refresh deployment** reads the record before parallel Agent/history reads; known success permits
concurrency. **Refresh record** preserves focus and ignores repeats. `createDeploymentStatusPanel`
polls pending work/cleanup across tabs/outages. `terminalOverview` shares reads; `recordGeneration`
rejects stale replies. `onFreshRecord`, unlike `show`, retries failed overviews on matching terminal reads.

If `detail.mts:renderOverview` lists the same Agent revision as failed, it clears earlier success
and refreshes panels. Activity shares the newest viewed version's read; older versions read
independently. **Completed** clears during loading without unfolding.
Both panels reject records that contradict the failure and offer manual refresh.

`detail.mts:versionNotice` shows **Deployed version** after completion if
selection remains unconfirmed.
**Last known selection** marks a failed selection refresh unless a newer
Agent reply (including Stop) confirmed selection. Unknown status stays read-only.
History warnings persist; cleanup preserves selection. Only
post-success reads confirm newer hidden selections; failures preserve ordering. Refusals clear
caches/reads and open details; matching errors share alerts; `401` expires sessions. Revision
changes replace **View deployment**; otherwise focus stays.

`repositoryAccess.message` appears without deployment; absent guidance leaves repository health unknown.

`agents/deployment-recovery.mts` places failure recovery above the summary;
`deployment-failure-steps.ts` classifies `deploy-again`, `logs` or `change`.
Denied log/version reads hide Logs for this sign-in. **Open Configuration draft** requires
Configuration `update`, exact bound Source `operate`, and no known read denial.
Read-only **Open draft** and **Deploy again** (`deploy-again`) require `deploy` and readable
Configuration; the latter focuses **Deploy new version**. Credential recovery
requires Agent saves. Hidden/unlisted current versions suppress recovery; viewed
versions retain results.
**Current observations** in `agents/deployment-diagnostics.mts` requests timestamped
`succeeded`, `failed`, or `unknown` diagnostics without changing deployment status.
Its bodyless POST requires Agent `read`/`operate` and exact Agent revision `read`.
**Edit current Configuration** never copies historical values. Versions outside
the newest page appear unreadable until an audited read (D758).

`parseEditor(true)` preserves invalid JSON on Save. Syntax errors get the
caret and, when space permits, an adjacent message.
Reduce oversized numbers like `1e400`.

After rereading Agent and Configuration, `detail.mts:saveConfigurationEdit`
PATCHes `values`, `expectedGeneration` and optional `secretBindings`. Verify
Configuration/Namespace identity, increased generation, values and bindings.
Save proxy changes or
**Cancel proxy edits** before **Save Configuration**. Proxy controls wait through save or
recovery. Proxy edits clear prior confirmations. Unknown outcomes, mismatches or
stale `409` require **Reload draft**. Keep edits until reload. Reveal the alert
and focus Reload unless focus moved.
Focused Save passes focus to **Checking Configuration…**, then **Edit Configuration** unless moved.
During [tab return](../platform-console.md#2-resolve-the-session-before-private-reads),
`console.mts:revalidateMountedAgent` first reconfirms access to that inert view.
Newer focus or selection cancels restoration and scrolling.

**Enable gateway password access** and **Collaboration and safety**
(`agents/gateway-safety.mts`) stage edits; **Cancel** discards them. Password access
references Compute's `OPENCLAW_GATEWAY_PASSWORD` through the default env alias.
Unsavable references replace the button with a hint. **Deploy** shows `stored-configuration-rules.ts`
refusals in order, or Kubernetes-only `agents/validate` refusals.

Saves preserve scroll and snapshots. Unsaved edits block deployment.
Pending saves and required Configuration reloads block tab and version changes.
`apps/controller/src/console/shell.mts:createShell` guards Account → Settings against
pending or dirty repository edits.
Blocked Back/Forward calls `apps/controller/src/console/navigation.mts:traverse`, which
restores the address without reload for missing or equal markers or impossible steps.
Overflowed markers are untracked.
Write refusals list required grants without guessing which failed. Preflight refusals name
read access, Workspace saves Agent `operate`. Without Agent `update`, Configuration `read` or
bound-source grants (the note names `operate` and Harness ServiceAccount `read`), the Console summarizes
plugins and repositories, drops retained plugin edits, disables authentication and skips denied reads.
Configuration and channel edits require Configuration `update` and exact Source `operate`.
Read-only drafts say so and omit the checklist without `deploy`.

**Plugins** (`agents/plugin-fields.mts:createPluginFields`) reports access failures
immediately. Unsupported-policy warnings and JSON guidance wait for the catalog check.

The picker can switch to **Available** automatically. Choosing **Available** preserves
a pending first page. **Configured** cancels it. Searches wait for discovery. Closing
keeps the query even if discovery prefetches an unfiltered page. **Configured** keeps
filters and open plugins across reopening and name updates. When names arrive, focus
stays on **Enable plugin** or **Back to plugins**.

`agents/plugins.mts:savePlugins` rereads without locking. Changes to the Agent,
Namespace, Configuration, selections or approvers block PATCH. Only a response
confirming identity and submitted settings clears the draft. The page reflects
intervening stops and deployments. **Reload plugin selections** discards edits and
rereads without PATCH. Success restores saved settings. Failure reopens the draft page.
The Plugin Driver validates selections before deployment [snapshots saved settings](../agent-plugins.md).

**Repositories** uses `createRepositoryFields` with exact-Agent discovery and
PATCHes `repositoryAccess`. Unsaved edits also block tabs; failed discovery leaves
access unverified.

Deployment rereads Agent and Configuration. Failed prerequisite reads, missing
authentication or required Slack bindings, and Teams block submission. Reload after
association, generation, authentication, plugin, execution mode, Backend or
repository access changes. Pending requests lock controls.

From saved versions, choose **Open draft**. **Deploy new version** uses saved
Configuration and plugins. The [POST](../../reference/api.md#post-namespacesnamespaceidagentsagentiddeploy)
includes `harnessOverrides` (possibly `{}`) and, after repository review,
`expectedRepositoryPolicyVersion`. Without review, the Console sends `null` only if
history loaded with no versions, a repository uses the `github-repository` profile
and `githubAppClientId` is absent. Otherwise it omits the field. OCC checks admission.
Success opens the version. Uncertainty disables Deploy. [Identify the version or ask an administrator before resubmitting](../../guides/topics/agent-revisions.md#update-and-deploy).

`drafts.mts:createDraftStore` isolates drafts by Namespace and Agent.
They stay in memory, outside URLs and browser storage.
`console.mts:resetReads` and `detail.mts:renderTab` capture fields except passwords.
Expiry, user changes, logout, exit and browser reload clear drafts.
Baselines guard saves. Channel drafts include controls and staged Sources.
After conflicts, **Reload draft** can reapply edits, flagging overlaps and skips.
After **Outcome unknown**, it discards edits. Save and Cancel clear captures.
Pending saves retain guards.

`dom.mts:dismissOnBackdrop` requires press and click outside the topmost editor.
Like Escape, cancellation discards channel drafts, clears Secret inputs, and
retains plugin selections. Pending channel saves and Secret creation prevent dismissal.

`apps/controller/src/console/channels.mts:renderChannels` renders Slack settings;
only **Open draft** permits editing. The
[console reference](../../reference/console/versions-and-channel-drafts.md)
owns Slack requirements and rejected native shapes; Teams remains native JSON.

The Slack drawer and Agent Credentials panel use `credential-source-picker.mts` to discover same-Namespace ready static Sources. The drawer selects app and bot tokens. The panel also selects Sources for signing, user, relay, and named-account credential references. The persisted Configuration binding is `{source:{kind:"credential_source",namespaceId,id},delivery:{type:"env"}}`. Ordinary edits preserve admitted Source references; a previous Namespace Secret binding requires a newly created Source. `agents/slack-directory.mts` sends `sourceId` to Channel directory lookup for channel, user, and approver search and name hydration. The API authorizes the target and exact Source `operate`, and rejects an unsupported owner before resolving custody. Console never exports a Source value.

With the drawer closed, `console.mts` rechecks draft
**Channels** access on tab return. Header **Refresh** uses `confirmForAgent` to require a valid
permission result. **Retry** keeps that requirement if the Agent read fails.
On a failed or invalid check, `agents/detail.mts` disables editing and deployment
and suggests **Refresh**. A confirmed denial names the missing permission.
Editing returns once the required grants are confirmed.

`agents/detail.mts:renderConfigurationTab` reads draft Harness authentication
from the Agent, or admitted authentication and channel `secretBindings` from the
version. Configuration bindings render Source references without retrieving credential values.
For direct Harness Secrets, `agents/secret-picker.mts:renderSecretReference` checks the Namespace
and readable Secret list before exact metadata reads. Names link to Secret metadata and consumers;
unlisted references show unavailable without an exact read. Loading and unavailable states stay
distinct, failures retain IDs, stale responses are ignored, and current 401s expire the session.

`apps/controller/src/console/channels/slack.mts:appendFields` separates channel
senders from DMs. Wildcard, empty, or omitted channel `users` selects **Allow
everyone**; explicit IDs fill the mutually exclusive input. Mention
requirements remain independent. `updatedSlack` replaces selected channels'
`users`, preserving DM and group policies, unrelated settings, and bindings.

The DM selector preserves omitted policies on existing configurations; new setup
starts with Allowlist. `validate` rejects empty/wildcard DM allowlists and
unsupported organization-wide policies. Selecting Open writes `allowFrom: ["*"]`;
leaving it for Allowlist or Pairing clears the wildcard input. Untouched lists
and native `dm.enabled` remain unchanged. Configuration save persists the
selection; redeployment applies it. See
[Slack policies](../../reference/configuration/secrets.md#native-channel-configuration).

`apps/controller/src/console/agents/detail.mts:renderAgentDetail` supplies the Namespace and saved bindings to the Slack drawer. `credential-source-picker.mts` lists readable ready static Sources from `GET /namespaces/:namespaceId/credential-sources`. Selection is staged until save. The Agent Credentials panel derives every required Slack binding name from the saved settings, including named accounts, and renders the same picker for each name.

Channel saves reread the Agent and Configuration. A changed Configuration, service principal, or generation requires **Reload draft** before writing. The Configuration JSON editor derives Source fields from the unsaved Slack references, so adding a reference and binding can be one atomic PATCH. PATCH sends `{values, expectedGeneration}` and the canonical binding map when bindings change. The API authorizes Configuration update and exact Source operate on every submitted Source. For a known denied binding, Console compares the submitted and saved Source identities; an unchanged denied binding blocks the save or Disable locally, while an operable replacement may proceed. A permission reread updates the dependent draft controls.

Source-bound Slack credentials require no Console IAM mutation. Deployment admission checks the deploying caller's exact Source `operate`. `agent-deployment-admission.ts` passes the saved Configuration bindings to `agent-credential-access.ts:grantDeployedAgentSources`. With OCC-managed transactional Native IAM, it can create missing exact grants for the Agent principal in the deploy unit. Otherwise, the selected IAM Driver must already authorize the Agent. Admission checks the Agent's authority. The Source owner and Compute must support Gateway startup delivery; selection metadata alone does not prove that capability.

Still-supported Namespace Secret consumers use `agents/secret-picker.mts` and their existing exact Secret permissions and access recovery. These paths are separate from Slack Source selection. `agents/credentials.mts:missingChannelCredentialGroups` blocks deploy until each enabled Slack reference has a Source binding. A channel validation 400 names the affected setting. After uncertain writes, reload before saving. Disabling a channel leaves running Agents unchanged.

<span id="5-provision-initial-runtime-credentials"></span>

<a id="5-save-authentication-and-deploy-the-first-revision" class="anchor-alias"></a>

### 5. Save authentication and deploy the first version

`apps/controller/src/console/agents/detail.mts:renderAgentDetail` rereads the
Agent and rejects changed bindings before saving authentication. PATCH replaces
the prior Harness `credentialSources` entry, preserving unrelated entries without
deleting the old source or revoking grants. After PATCH,
`apps/controller/src/console/agents/credential-access.mts:ensureCredentialOperateBinding`
grants the Agent service principal exact Secret (`api_key` or imported `codex_pat`)
or CredentialSource `operate` through the actor's IAM authority. Managed
ServiceAccount PATs and runtime authentication skip this grant.

Grant failure preserves saved authentication and freezes controls. `credentials.mts:grantWarning`
names the outcome; members send no grant and get no retry. **Retry credential access**
rechecks identity and bindings before granting. Uncertain PATCH requires **Reload authentication
source**. Pending access survives navigation and holds deployment until confirmed or reloaded;
members' unverified grants do not. Administrator Namespace IAM denials also hold deployment.
Admission remains authoritative; confirmed access does not prove provider readiness.

Direct Save refuses a changed list on reread and asks for **Reload direct API credentials**.
After PATCH, known members skip grants. Refresh, deletion or session expiry (401) stops further
requests. The list stays saved and the warning groups Sources by next step.

Authentication and JSON Save preflight 403 call `detail.mts:retireSaveRead`. The shell's
`onProtectedReadDenied` clears that Agent's scoped drafts and retires its view before
completion handlers run. The causal receipt and request ID remain; history cannot restore data. Binding preflight uses the same boundary. Retry receipts preserve
prior saved-binding success and identify the failed read, without names or identifiers.
No write or grant starts on denied preflight. Transient reads and PATCH refusals keep their
contextual recovery. Lifecycle polling remains separately owned.

The Console disables Deploy when permission checks find a missing `operate`
grant. The Agent's [permission response](../../reference/api.md#get-namespacesnamespaceidagentsagentidpermissions)
names denied Source bindings for callers who can read the Configuration and
either update it or deploy the Agent. Deploy checks each bound Source again.
Deployment requires neither draft editing nor Source metadata read access.

For direct Harness Secrets, `permissions/secrets` names readable Secrets and
counts hidden ones (D756). After a generic deployment `403`, the Console
checks that answer again and shows any missing grant in the alert.

**Operator-managed credentials** saves `{ "method": "runtime" }` without a source,
requiring readable version history and an unchanged draft. API authorization and
Driver compatibility remain authoritative.

**Open draft** shows bound Slack Credential Sources without proving live health.

`OpenClawController.deployAgent` checks transport credentials before admission.
Before the first version, Agent `read`/`operate` plus `deploy` authorize Compute
to check ownership/workloads and create missing whole Secrets, preserving matching
groups. Bytes enter neither Configuration nor audit.
Failure admits no version; retry rechecks status. Missing credentials after an
earlier version require operator investigation. Model and channel credentials stay separate.

### 6. Read and replace live workspace files

`apps/controller/src/console/agents/workspace.mts:renderWorkspaceFiles`.
Moved to [Agent workspace files](agent-workspace-files.md#6-read-and-replace-live-workspace-files).

<span id="stop-agent"></span>

### 7. Request a stop and read back the Agent

`apps/controller/src/console/agents/stop.mts:createAgentStop`.
Moved to [Agent stop and deletion](agent-stop-and-deletion.md#7-request-a-stop-and-read-back-the-agent).

<span id="7-confirm-deletion-and-read-back-the-agent"></span>
<span id="7.-confirm-deletion-and-read-back-the-agent"></span>

### 8. Confirm deletion and read back the Agent

`apps/controller/src/console/agents/deletion.mts:createAgentDeletion`.
Moved to [Agent stop and deletion](agent-stop-and-deletion.md#8-confirm-deletion-and-read-back-the-agent).

## Debugging and Verification

- Run `node --test tests/browser/console-deployment-activity.test.ts`: Controller-backed
  disclosure, overlap, and refusal checks, not runtime proof.

- Listing Secrets requires Namespace `read`. Each entry requires Secret `read`.
- After partial saves, check Configuration bindings, credential metadata and Agent IAM
  before retrying. Confirm runtime delivery separately.
- Compare `Agent.plugins` with the snapshot. Deployment applies plugin edits.
- [Console recovery](../../reference/console.md#failures-and-logout)

## Related docs

- [Agent lifecycle reference](../../reference/agents.md#deletion)
- [Agent plugin flow](../agent-plugins.md)
- [Agent sharing flow](agent-sharing.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-06 08:42: Clarify deployment and recovery. (authoring-run/96355076-a31a-4616-bf03-4c1f44745e67 - 9e4765375f5341c444c335fa0b8d26fbec294add)
- 2026-12-05 06:50: Explain missing Source grants for deployers. (authoring-run/cd56a673-9691-46c3-8658-3994112d4d3e - d28836c1a813a5f2b1c36c0bc7a9fd781a21aaef)

[Console Agent editing documentation history](agent-editing/history.md) preserves the older dated entries.
