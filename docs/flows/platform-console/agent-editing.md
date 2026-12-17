---
created: 2026-09-09
updated: "2026-12-17"
last_updated_session: "authoring-run/85f79db4-f7a5-4c39-84ea-b64b6ea04be0"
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
    Y -->|stored or not required| G["Check Source grants at admission"]
    G -->|authorized| R["Admit immutable version"]
    G -->|refused| N
    Z -->|stored| G
    Z -->|failed or uncertain| N["Show recovery; create no version"]
    Y -->|missing after earlier version| N
    F -->|attempt managed Proxy grant| V["Confirm exact Source grant"]
    F -->|known member or no explicit grant| W
    V -->|confirmed| W["Reload saved draft"]
    V -->|grant fails or remains uncertain| X["Keep saved authentication and offer grant retry"]
    X -->|same Agent principal, Configuration and binding| V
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
Saving Configuration and channels requires Configuration `update` and `operate` on retained Sources.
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

From a saved version, choose **Open draft**. **Deploy new version** sends
[`development`](../../reference/agents/deployment.md#development-mode) in the [POST](../../reference/api.md#post-namespacesnamespaceidagentsagentiddeploy).
With a saved model provider, the Console omits `harnessOverrides`. Otherwise it sends
the overrides or `{}`. **Development mode** starts clear and resets on submission.
The version records the choice, Configuration and plugins.

After repository review, the Console sends `expectedRepositoryPolicyVersion`
with the reviewed version. Without review, it sends `null` only when history
loaded with no versions, a repository uses the `github-repository` profile
and `githubAppClientId` is absent. Otherwise it omits the field.
OCC checks admission. Success opens the version. Uncertainty disables Deploy.
[Identify the version or ask an administrator before resubmitting](../../guides/topics/agent-revisions.md#update-and-deploy).

`drafts.mts:createDraftStore` isolates drafts by Namespace and Agent.
They stay in memory, outside URLs and browser storage.
`console.mts:resetReads` and `detail.mts:renderTab` capture fields except passwords.
Expiry, user changes, logout, exit and browser reload clear drafts.
Baselines guard saves. Channel drafts include controls and staged Sources.
After conflicts, **Reload draft** can reapply edits, flagging overlaps and skips.
After **Outcome unknown**, it discards edits. Save and Cancel clear captures.
Pending saves retain guards.

`dom.mts:dismissOnBackdrop` requires press and click outside the topmost editor.
Like Escape, cancellation discards channel drafts, clears credential inputs, and
retains plugin selections. Pending channel saves and Source enrollment prevent dismissal.

`apps/controller/src/console/channels.mts:renderChannels` renders Slack settings;
only **Open draft** permits editing. The
[console reference](../../reference/console/versions-and-channel-drafts.md)
owns Slack requirements and rejected native shapes; Teams remains native JSON.

The Slack drawer stages app and bot token Sources. The Credentials panel also
covers signing, user, relay and named-account references. The panel derives required names from saved settings.
`credential-source-picker.mts` lists readable, ready static Sources through
`GET /namespaces/:namespaceId/credential-sources` in the same Namespace. Ordinary edits preserve Source references. Save stores
`{source:{kind:"credential_source",namespaceId,id},delivery:{type:"env"}}`.
`agents/slack-directory.mts` sends the bot `sourceId` for channel, user and
approver searches and name lookup. The API checks the target and exact Source
`operate` and rejects unsupported owners before resolving credentials.

With the drawer closed, `console.mts` rechecks draft
**Channels** access on tab return. Header **Refresh** uses `confirmForAgent` to require a valid
permission result. **Retry** keeps that requirement if the Agent read fails.
On a failed or invalid check, `agents/detail.mts` disables editing and deployment
and suggests **Refresh**. A confirmed denial names the missing permission.
Editing returns once the required grants are confirmed.

`agents/detail.mts:renderConfigurationTab` reads draft Harness authentication
from the Agent, or admitted authentication and channel `secretBindings` from the
version. Configuration bindings render Source references without retrieving credential values.
Model authentication renders the canonical Source reference. Source metadata discovery may supplement its display, but editing a known Source uses the exact Agent update and Source operate path without requiring discovery read.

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

Channel saves reread Agent and Configuration. A changed Configuration, service
principal or generation requires **Reload draft**. The JSON editor derives fields
from unsaved Slack references. One PATCH can save values and bindings together.
OCC checks Configuration `update` and each submitted Source's `operate`. An unchanged
denied binding blocks Save or Disable locally. An operable replacement can proceed.
A fresh permission read updates dependent controls.

`agents/credentials.mts:missingChannelCredentialGroups` blocks deployment for
missing Slack bindings. Validation errors (400) name the setting. After an
uncertain PATCH, use **Reload draft** to check saved settings before another channel write.
Disabling a channel leaves running Agents unchanged.

For Slack Source changes, **Credentials** and **Edit Slack** call
`access-reasons.mts:credentialAccessAtDeploy` to explain who can grant access.
Neither writes IAM policy. At deployment, `agent-deployment-admission.ts`
passes Configuration bindings to `agent-credential-access.ts:grantDeployedAgentSources`.
OCC checks the caller's exact Source `operate`. Transactional Native IAM can
grant missing access to the Agent principal in the same transaction. Otherwise
the Agent must already have access. Admission checks Agent authority. Gateway
startup also requires delivery support from the Source owner and Compute.

<span id="5-provision-initial-runtime-credentials"></span>

<a id="5-save-authentication-and-deploy-the-first-revision" class="anchor-alias"></a>

### 5. Save authentication and deploy the first version

`agents/detail.mts:renderAgentDetail` verifies the Agent and Namespace and
rereads the service principal, Configuration ID and `harnessAuth`. Changes stop
the save. PATCH replaces the model entry in `credentialSources`, preserving
unrelated entries, the old Source and its grants. The reply must confirm the
principal, Configuration, authentication and Source list. An uncertain PATCH
requires **Reload authentication source**.

Direct and Embedded model Sources rely on deployment admission. For a requested
managed Proxy grant, `credential-access.mts:ensureCredentialOperateBinding`
checks or grants exact Source `operate` to the Agent principal. Known members
skip IAM reads and writes here. Their unverified access offers no retry and
does not itself block deployment.

A failed grant preserves the save and locks the authentication fields. `credentials.mts:grantWarning` explains the
outcome. **Retry credential access** rechecks identity and binding before the
grant, without repeating PATCH. An unfinished save holds deployment across navigation
until confirmed or reloaded. Access alone cannot establish provider readiness.

The separate direct API editor rejects a changed list before PATCH. After
an uncertain save, use **Reload direct API credentials**. After a confirmed
save, known members skip grants. Other sessions check each Source, stopping on
Refresh, deletion or session expiry. Failures leave the list saved and group
Sources by next step.

Authentication and JSON Save preflight 403 call `detail.mts:retireSaveRead`. The shell's
`onProtectedReadDenied` clears that Agent's scoped drafts and retires its view before
completion handlers run. The causal receipt and request ID remain; history cannot restore data. Binding preflight uses the same boundary. Retry receipts preserve
prior saved-binding success and identify the failed read, without names or identifiers.
No write or grant starts on denied preflight. Transient reads and PATCH refusals keep their
contextual recovery. Lifecycle polling remains separately owned.

Missing caller Source `operate` disables Deploy. A pending credential policy read or missing
Agent grant alone leaves Deploy available. If the saved model Source grant is
missing and deployment cannot add it, Deploy asks an Installation administrator
to grant access. `apps/controller/src/http/permission-advice.ts:getAgentCallerPermissions`
reports the IAM policy owner's `deployGrantsSources`. The Console checks `deploy`
before suggesting deployment. Refocus refreshes advice after missing grants,
failed authentication grants and successful credential saves, including Slack
bindings in Credentials or Edit Slack. The Agent's [permission response](../../reference/api.md#get-namespacesnamespaceidagentsagentidpermissions)
names denied Source bindings for callers who can read the Configuration and
either update it or deploy the Agent. Deploy checks each bound Source again.
Deployment requires neither draft editing nor Source metadata read access.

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

- Discovery needs Source `read`. A known binding uses exact Source `operate`.
- After partial saves, check Configuration bindings, Source metadata and Agent IAM
  before retrying. Confirm runtime delivery separately.
- Compare saved `Agent.plugins` with the version snapshot. Deployment applies edits.
- [Console recovery](../../reference/console.md#failures-and-logout) covers session,
  permission and network failures.

## Related docs

- [Agent lifecycle reference](../../reference/agents.md#deletion)
- [Agent plugin flow](../agent-plugins.md)
- [Agent sharing flow](agent-sharing.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-17 07:12: Clarify provider overrides and grant checks. (authoring-run/85f79db4-f7a5-4c39-84ea-b64b6ea04be0 - 538d4a9f6f92bc58b72fba023956bc053fd5d61a)
- 2026-12-14 16:56: Distinguish caller permission from Agent grants at deployment (authoring-run/0a00920a-4afc-4333-8e19-99553c425fe8 - 1e6edef875094278f2e2ad7dc068fefe2d8d31f9)
- 2026-12-07 22:26: Explain development mode for each new version. (authoring-run/18e3f57f-f405-4556-99ad-9fe40049c439 - cf05ac70fe37e165ddec22b873720724e2b373c3)
- 2026-12-06 08:42: Clarify deployment and recovery. (authoring-run/96355076-a31a-4616-bf03-4c1f44745e67 - 9e4765375f5341c444c335fa0b8d26fbec294add)
- 2026-12-05 06:50: Explain missing Source grants for deployers. (authoring-run/cd56a673-9691-46c3-8658-3994112d4d3e - d28836c1a813a5f2b1c36c0bc7a9fd781a21aaef)

[Console Agent editing documentation history](agent-editing/history.md) preserves the older dated entries.
