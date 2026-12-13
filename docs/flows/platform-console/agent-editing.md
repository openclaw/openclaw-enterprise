---
created: 2026-09-09
updated: 2026-12-13
last_updated_session: authoring-run/b058b388-d140-4936-9566-f1fd1d584f49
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
    P -->|access unconfirmed| H["Keep unsaved edits"]
    P -->|confirmed save denial| I{"Save pending or reload required?"}
    I -->|yes| H
    I -->|no| J["Discard unsaved plugin edits"]
    B --> Q["Deploy saved draft"]
    B --> D["Read or write workspace files (workspace files trace)"]
    B --> E["Confirm Agent deletion (stop and deletion trace)"]
    B --> S["Confirm Agent stop (stop and deletion trace)"]
  end
  subgraph API["Controller API"]
    C --> F["Authorize exact request"]
    P -->|save allowed| PA["PATCH exact Agent plugin map"]
    PA --> F
    Q --> Y["Authorize and check deployment"]
    Y -->|missing, no earlier version| Z["Compute creates Agent-owned credentials"]
    Y -->|stored or not required| R["Admit immutable version"]
    Z -->|stored| R
    Z -->|failed or uncertain| N["Show recovery; create no version"]
    Y -->|missing after earlier version| N
    F -->|managed Proxy grant needed| V["Confirm exact credential grant"]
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

`detail.mts:versionNotice` awaits selection after success; unknown status stays read-only. Agent
replies confirm selection; failed checks show **Last known selection** unless a newer reply
(including Stop) confirmed it. History warnings persist; cleanup preserves selection. Only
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
**Deploy new version** sends the [development choice](../../reference/agents/deployment.md#development-mode)
for this deployment. The checkbox starts clear. The saved version records the
choice with the admitted Configuration and plugins.
**Edit current Configuration** never copies historical values. Versions outside
the newest page appear unreadable until an audited read (D758).

On Save, `parseEditor(true)` preserves invalid JSON. Keep the caret at the reported
syntax error. Show the message alongside it when space permits. Reduce oversized
numbers like `1e400`.

`detail.mts:saveConfiguration` rereads Agent and Configuration before PATCHing
`{ values, expectedGeneration }`, preserving `secretBindings`. Confirm Configuration/Namespace
identity, newer generation and values/bindings. Save proxy changes or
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

Saves preserve scroll and admitted snapshots. A refused write keeps edits.
Unsaved edits block deployment. Pending saves block tab and version changes.
`apps/controller/src/console/shell.mts:createShell` guards Account → Settings against
pending or dirty repository edits.
Blocked Back/Forward calls `apps/controller/src/console/navigation.mts:traverse`, which
restores the address without reload for missing or equal markers or impossible steps.
Overflowed markers are untracked.
Write refusals list required grants. Preflight identifies missing read access.
Workspace saves require Agent `operate`. Without Agent `update`, Configuration
`read` or required credential grants, the Console summarizes plugins and
repositories, disables authentication and skips denied reads. Notices cover
Source `operate` and Harness ServiceAccount `read` where applicable.
Read-only drafts hide the checklist without `deploy`.

**Plugins** preserves edits during pending, failed or superseded access checks.
On a permission change, `agents/plugins.mts:settleEdits` discards unsaved edits
only after a current, confirmed denial of Agent save access. It waits for pending
saves and preserves edits that require a reload.
On refocus, changed default approvers block deployment until the reader reloads
plugin selections. An empty list differs from inherited routing.
When access returns, Plugins refreshes account choices even after a tab switch.
Use **Reload plugin selections** if a confirmed attachment is missing.

`agents/plugin-fields.mts:createPluginFields` shows access failures immediately.
Unsupported-policy warnings and JSON guidance wait for the catalog check.

The picker can open **Available** automatically. Selecting it keeps a pending
first page. **Configured** can cancel discovery but keeps local catalog reads
for names. Searches wait for discovery. Reopening preserves
the query across prefetch. **Configured** also keeps filters and expanded plugins.
Name updates preserve focus on **Enable plugin** or **Back to plugins**.

`agents/plugins.mts:savePlugins` rereads without locking. Agent, Namespace,
Configuration, selection or approver changes block PATCH. Confirmation must match
identity and settings before clearing edits. The page reflects intervening stops
and deployments. Reload discards edits and rereads without PATCH. Success restores
saved settings. Failure reopens the draft. The Plugin Driver validates selections before deployment
[snapshots saved settings](../agent-plugins.md).

**Repositories** uses `createRepositoryFields` with exact-Agent discovery and
PATCHes `repositoryAccess`. Unsaved edits also block tabs; failed discovery leaves
access unverified.

Deployment rereads Agent and Configuration, requires authentication and
Slack bindings, and blocks Teams. Reload if association, generation,
authentication, plugins, execution mode, Backend, or repository access change.
Pending requests lock controls. Snapshot views deploy current settings. Failed
reads prevent the bodyless deploy POST. Success opens the version. Read history
before retrying an uncertain POST. Browser reads are separate from admission.

`apps/controller/src/console/drafts.mts:createDraftStore` holds document-local drafts.
`console.mjs:resetReads` and `detail.mjs:renderTab` capture fields before teardown,
excluding passwords. Namespace and Agent keys isolate drafts; session expiry,
user change, logout, exit, and reload clear them. Nothing enters browser storage
or URLs. Configuration, authentication, and channel baselines prevent stale saves;
channel snapshots include controls and staged Source references. Reload draft reapplies
only the reader's edits, naming overlaps and skipped choices. Save and Cancel
clear captures; pending saves retain recovery guards.

`dom.mts:dismissOnBackdrop` requires press and click outside the topmost editor.
Like Escape, cancellation discards channel drafts, clears credential inputs, and
retains plugin selections. Pending channel saves and Source enrollment prevent dismissal.

`apps/controller/src/console/channels.mts:renderChannels` renders Slack settings;
only **Open draft** permits editing. The
[console reference](../../reference/console/versions-and-channel-drafts.md)
owns Slack requirements and rejected native shapes; Teams remains native JSON.

`agents/detail.mts:renderAgentDetail` supplies the Slack drawer's Namespace and bindings.
`credential-source-picker.mts` lists readable, ready static Sources via
`GET /namespaces/:namespaceId/credential-sources`. The drawer stages app and bot Source references.
**Credentials** covers all enabled settings, including signing, user, relay and named
accounts. Configuration stores `{source:{kind:"credential_source",namespaceId,id},delivery:{type:"env"}}`.
Edits preserve references. A legacy Namespace Secret binding needs a new Source.

`agents/slack-directory.mts` uses `sourceId` to search for channels, users and
approvers and retrieve their names.
The API checks target access and exact Source `operate`, rejecting unsupported owners
before resolving custody. The Console never exports stored Source values.

With the drawer closed, `console.mts` rechecks draft **Channels** access on tab
return. **Refresh** requires a valid permission result. **Retry** keeps that
requirement if the Agent read fails. Failed checks block editing and deployment
until **Refresh** confirms access.

`agents/detail.mts:renderConfigurationTab` reads draft Harness authentication
from the Agent or admitted authentication and channel `secretBindings` from the
version. Configuration and model authentication show Source references without
fetching credentials. Editing a known model binding requires Agent `update` and Source
`operate`. Discovery is optional.

`agents/harness-auth.mts:createHarnessAuthFields` preserves cleared pickers across
delivery changes. If a method disappears, choose another or **Reload authentication source**
before saving. **None** removes the binding.
`agents/device-login.mts:createDeviceLogin` keeps refused OAuth checks paused
across draft reloads. Select **Retry login check** if available. If OCC refused
Source creation, cancel and restart login.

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

Before saving, **Credentials** and **Channels** reread and check Agent and Configuration
IDs and Configuration generation. **Channels** also checks the service principal.
Changes require **Reload draft**.

Unsaved Slack references determine JSON editor Source fields. One PATCH sends
`{values, expectedGeneration}` plus any changed binding map in full.
The JSON editor, Channels and Credentials reject saves retaining denied Sources.
**Disable** preserves bindings, so replace denied Sources first.
The API checks Configuration `update` and exact `operate` on each submitted Source.

`agents/configuration-credentials.mts:trackSavedBindings` tracks the latest
Configuration generation. Source changes invalidate previous permission checks even under
unchanged binding names. Neither save receipts nor earlier refocus reads
confirm coverage. The Console rechecks saved bindings after each reply.
Deploy and dependent saves await current permissions for displayed bindings.
Failed or invalid checks preserve saved replacements. **Refresh** retries.
Denials identify missing access. Agent `update` and Configuration `read`
denials remain effective throughout.

Slack Source binding needs no Console IAM mutation. Deployment checks caller
`operate` on each Source. `agent-deployment-admission.ts` passes bindings to
`agent-credential-access.ts:grantDeployedAgentSources`. With OCC-managed transactional
Native IAM, deployment can grant the Agent exact Source `operate` access.
Otherwise the Agent needs prior access. Admission verifies that access. The Source owner and Compute
must support Gateway startup delivery.

`agents/credentials.mts:missingChannelCredentialGroups` blocks deploy until each enabled Slack reference has a Source binding. A channel validation 400 names the affected setting. An uncertain PATCH blocks another write until Refresh. Disabling a draft channel changes Configuration but does not stop a running Agent.

<span id="5-provision-initial-runtime-credentials"></span>

<a id="5-save-authentication-and-deploy-the-first-revision" class="anchor-alias"></a>

### 5. Save authentication and deploy the first version

`apps/controller/src/console/agents/detail.mts:renderAgentDetail` rereads the
Agent and rejects changed bindings before saving authentication. PATCH replaces
the prior Harness `credentialSources` entry, preserving unrelated entries without
deleting the old source or revoking grants. Deployment admission delegates direct Source access
when Native IAM supports it. For managed Proxy Sources, the Console verifies
the Agent principal before `credential-access.mts:ensureCredentialOperateBinding`
grants access. Retrying a failed grant neither recreates the Agent nor saves the
binding again. Admission remains authoritative.

Direct Save refuses a changed list on reread and asks for **Reload direct API credentials**.
After PATCH, known members skip grants. Refresh, deletion or session expiry (401) stops further
requests. The list stays saved and the warning groups Sources by next step.

Authentication and JSON Save preflight `403` responses trigger
`detail.mts:retireSaveRead`. Binding preflight shares `onProtectedReadDenied`,
which clears that Agent's drafts and retires its view before callbacks.
History cannot restore them. The denial and request ID remain.
Retry reports prior binding success and the failed read without names or IDs.
No write or grant starts. Transient reads and PATCH refusals retain recovery.
Lifecycle polling stays separate.

When Installation administration ends, `console.mts` hides Namespace choices.
Only the latest list restores readable choices, even after draft denial closes
the editor. **Refresh** retries failed reads.

A missing Source `operate` grant blocks Deploy. The Agent's [permission response](../../reference/api.md#get-namespacesnamespaceidagentsagentidpermissions)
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

- Source discovery requires Source `read`; a known binding uses exact Source `operate` without discovery.
- After a partial save, inspect Configuration bindings, credential metadata, and Agent IAM
  before retrying; storage and binding do not prove runtime delivery.
- After a plugin edit, compare saved `Agent.plugins` with the version's plugin
  snapshot; an Agent update installs or activates no plugin until a deployment.
- [Console failures](../../reference/console.md#failures-and-logout) covers session,
  permission, and network recovery.

## Related docs

- [Agent lifecycle reference](../../reference/agents.md#deletion)
- [Agent plugin flow](../agent-plugins.md)
- [Agent sharing flow](agent-sharing.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-13 16:09: Explain Namespace recovery. (authoring-run/b058b388-d140-4936-9566-f1fd1d584f49 - aaf288fcbd3d3dc47c6a78a2d4bafd4460029454)
- 2026-12-13 13:30: Explain editor recovery after delivery changes and refused OAuth checks. (authoring-run/50c41f09-53bc-4b83-9e24-d4919f91237b - e31f1a49fdd938506141c8f0d48b2fe26b4a49fd)
- 2026-12-10 21:35: Check saved bindings and changed default approvers on refocus. (authoring-run/30f58243-5a2c-4e6a-97b3-3d65ee17c249 - 8365faddef581d8214417e66578abeef6ae1c590)
- 2026-12-09 02:15: Clarify when Source checks block saves and when Plugins discards edits. (authoring-run/a3600c54-9282-4848-8d95-4caaca4ad97e - d2a9335383d831045a2b79255c47ffd646a1d4e5)
- 2026-12-07 22:26: Explain development mode for each new version. (authoring-run/18e3f57f-f405-4556-99ad-9fe40049c439 - cf05ac70fe37e165ddec22b873720724e2b373c3)
- 2026-12-06 11:27: Explain access checks after Source changes and plugin account recovery. (authoring-run/d79d34c9-f287-4b4b-99f9-392356b01882 - 143a068bee814ec5b9416f29bcfdd418ef96fed1)
- 2026-12-05 06:50: Explain missing Source grants for deployers. (authoring-run/cd56a673-9691-46c3-8658-3994112d4d3e - d28836c1a813a5f2b1c36c0bc7a9fd781a21aaef)

[Console Agent editing documentation history](agent-editing/history.md) preserves the older dated entries.
