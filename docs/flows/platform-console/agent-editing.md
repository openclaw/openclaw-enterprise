---
created: 2026-09-09
updated: 2026-12-03
last_updated_session: authoring-run/2843eebf-3600-483e-b02d-b052743946d5
---

# Console Agent editing and runtime requests

## Overview

Related flows: [parent](../platform-console.md),
[workspace files](agent-workspace-files.md), [stop and deletion](agent-stop-and-deletion.md).

## Entry Points

- `apps/controller/src/console/agents/detail.mts:renderAgentDetail` loads Agent detail and actions.
- `apps/controller/src/console/agents/credentials.mts:createChannelSecretsPanel` saves channel Secret bindings.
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

After the Agent read, `loadDetails` settles history/snapshot independently.
History errors warn beside readable drafts, blocking Deploy.
`snapshotErrorPanel` explains Configuration refusal and hides drafts. `401` returns to sign-in.

Browsing: `packages/occ/src/agent-queries.ts:listAgents`, `listRevisions`,
`getAgentForBrowsing`, and `getRevisionForBrowsing`.
`packages/occ/src/state/postgres-state.ts:browseSavedConfiguration` returns metadata
and `configurationReadError` on decode failure. Operational reads/queries stay strict. Unreadable drafts block editing/deployment without defaults.
**Selected for service** uses `activeRevisionId`.
**Viewing version** switches `revision=draft`/`revision=<id>` without activation.
With Configuration `read`, **Draft credentials** and **Draft repositories** open drafts without copying snapshots.
**Load older versions** appends, retaining selection and focusing the picker after pagination.
`deploymentStatus`/`deploymentErrorCode` mark failures after reload, excluding superseded/stopped.

**Deployment** shows activity, records and diagnostics (`agents/deployment-evidence.mts`).
Open panels hold their height while replacements load. `console.css` can anchor the viewed record.
Queued responses respect the fold. Failures show recovery. `renderTab` offers Retry for transient errors.
Completion folds after `FIRST_ACTIVITY_WAIT_MS` unless cleanup, warnings,
repository access or overview errors need attention. Outcomes remain.

**Refresh deployment** queues the latest readable record, then parallel Agent/history
reads. Known success allows all three concurrently. **Refresh record** rereads the
viewed version, preserves focus and ignores repeats. `createDeploymentStatusPanel`
polls pending deployments/cleanup across tabs and outages. `show` never calls
`onFreshRecord`, which retries failed overviews on fresh matching terminal reads.
`terminalOverview` shares per-outcome reads. `recordGeneration` rejects stale records.
After success, `detail.mts:versionNotice` awaits selection. Unknown status stays read-only.
Agent responses confirm selection. Failed Agent/history checks show **Last known selection**
unless a newer response, including Stop, confirmed it. History warnings persist.
Cleanup warnings preserve selection. Only post-success reads confirm
newer hidden selections. Failures preserve that ordering for the same selection.
Refusals clear caches/reads, opening details. Matching errors share alerts. `401` expires sessions.
Revision changes replace **View deployment**. Otherwise focus stays.

Each surface shows revision-specific `repositoryAccess.message` beside unchanged outcomes.
Conditions reveal details without deploying. Missing guidance leaves repository health unknown.

`agents/deployment-recovery.mts` places failure recovery above the summary;
`deployment-failure-steps.ts` classifies `deploy-again`, `logs` or `change`.
Denied log/version reads hide Logs for this sign-in. **Open Configuration draft** requires
Configuration `update`, bound Secret `operate`, and no known read denial.
Read-only **Open draft** and **Deploy again** (`deploy-again`) require `deploy` and readable
Configuration; the latter focuses **Deploy new version**. Credential recovery
requires Agent saves. Hidden/unlisted current versions suppress recovery; viewed
versions retain results.
**Current observations** in `agents/deployment-diagnostics.mts` requests timestamped
`succeeded`, `failed`, or `unknown` diagnostics without changing deployment status.
Its bodyless POST requires Agent `read`/`operate` and exact Agent revision `read`.
**Deploy new version** admits the saved draft's Configuration and plugins.
**Edit current Configuration** never copies historical values. Missing `operate`
on a bound Secret disables deployment. Permissions list readable Secrets lacking
`operate` and count the rest without names (D756). After deployment, versions outside the newest page
appear unreadable until an audited read (D758).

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

Saves preserve scroll and admitted snapshots. Refusals keep edits.
Unsaved edits block deployment. Pending saves block tab and version changes.
`apps/controller/src/console/shell.mts:createShell` guards Account → Settings against
pending or dirty repository edits.
Blocked Back/Forward calls `apps/controller/src/console/navigation.mts:traverse`, which
restores the address without reload for missing or equal markers or impossible steps.
Overflowed markers are untracked.
Write refusals list required grants without guessing which failed. Preflight refusals name
read access, Workspace saves Agent `operate`. Without Agent `update`, Configuration `read` or
bound-source grants (the note names `operate` and Harness ServiceAccount `read`), the Console summarizes
plugins and repositories, drops retained plugin edits, disables authentication and skips denied reads.
Configuration and channel edits require Configuration `update` and bound Secret `operate`.
Channels can replace bindings if all denied Secrets have Slack token names.
Read-only drafts say so and omit the checklist without `deploy`.

**Plugins** (`agents/plugin-fields.mts:createPluginFields`) reports access failures
immediately. Unsupported-policy warnings and JSON guidance wait until
**Checking plugin catalog availability…** ends.

An untouched picker can switch to **Available**. Choosing **Available** keeps
an outstanding first-page load. Choosing **Configured** cancels it. Searches
wait for the catalog. Closing keeps the query, though discovery can prefetch
an empty query. On **Configured**, filters and open plugins survive name updates
and reopening. If the plugin name arrives while **Enable plugin** has focus,
Space still toggles that checkbox in the draft. If you moved to **Back to plugins**,
Space returns to the filter.

`agents/plugins.mts:savePlugins` rereads the Agent before PATCH without locking it.
If Agent, Namespace, Configuration, selections, or approvers differ from the editor
baseline, it sends no write. The editor clears the draft only when the response
confirms identity and submitted settings. The page rebuilds from that response,
including any Stop or deployment since page load.
**Reload plugin selections** discards the draft and rereads the Agent without
repeating PATCH. Success rebuilds the editor from saved settings. Failure reopens
the draft page. The Plugin Driver
validates the selections before deployment [snapshots the saved settings](../agent-plugins.md).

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
channel snapshots include controls and staged Secret metadata. Reload draft reapplies
only the reader's edits, naming overlaps and skipped choices. Save and Cancel
clear captures; pending saves retain recovery guards.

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
version. `agents/secret-picker.mjs:renderSecretReference` checks the source Namespace.
Without Installation administrator access, it reads the readable Namespace's
Secret list once per Agent view before exact metadata reads. Omitted Secrets show as unavailable
without audited exact-read denials (2619). Successful reads show names and IDs.
Names link to metadata and consumers at `/console/secrets?secret=<id>`.
Secret fields link listed Secrets. Unlisted Secrets show the same unavailable text (D757).
Absent, loading, and unavailable states stay distinct. Failures retain IDs.
Stale responses are ignored. Current 401s expire the session. Summaries need neither
collection permission nor Secret values.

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

Still-supported Namespace Secret consumers use `agents/secret-picker.mts` and their existing exact Secret permissions and access recovery. These paths are separate from Slack Source selection. `agents/credentials.mts:missingChannelCredentialGroups` blocks deploy until each enabled Slack reference has a Source binding. A channel validation 400 names the affected setting. An uncertain PATCH blocks another write until Refresh. Disabling a draft channel changes Configuration but does not stop a running Agent.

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

Grant failure preserves saved authentication and freezes controls. `credentials.mjs:grantWarning`
names the outcome; members send no grant and get no retry. **Retry credential access**
rechecks identity and bindings before granting. Uncertain PATCH requires **Reload authentication
source**. Pending access survives navigation and holds deployment until confirmed or reloaded;
members' unverified grants do not. Administrator Namespace IAM denials also hold deployment.
Admission remains authoritative; confirmed access does not prove provider readiness.

Authentication and JSON Save preflight 403 call `detail.mts:retireSaveRead`. The shell's
`onProtectedReadDenied` clears that Agent's scoped drafts and retires its view before
completion handlers run. The causal receipt and request ID remain; history cannot restore data. Binding preflight uses the same boundary. Retry receipts preserve
prior saved-binding success and identify the failed read, without names or identifiers.
No write or grant starts on denied preflight. Transient reads and PATCH refusals keep their
contextual recovery. Lifecycle polling remains separately owned.

Deployment also authorizes the caller's Secret `operate` on each bound Secret. When the
Agent's `permissions/secrets` answer lists one, Deploy is disabled with a note naming it; a
generic deploy `403` rereads the answer and names them in its alert. A caller with Agent
`deploy` but neither update gets an answer only on the Secrets the draft binds.

**Operator-managed credentials** saves `{ "method": "runtime" }` without a source,
requiring readable version history and an unchanged draft. API authorization and
Driver compatibility remain authoritative.

**Open draft** shows bound Slack Credential Sources without proving live health.

`OpenClawController.deployAgent` checks transport credentials before admission.
Before the first version, Agent `read`/`operate` plus `deploy` authorize Compute
to check ownership/workloads and create missing whole Secrets, preserving matching
groups. Bytes enter neither Configuration nor audit.
Failure admits no version; retry rechecks status. Missing credentials after an
earlier version require operator investigation. Model/channel Secrets stay separate.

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

- A denied Secret list requires collection `read`; a missing menu entry may lack
  exact Secret `read`.
- After a partial save, inspect Configuration, Secret metadata, and Agent IAM
  bindings before retrying; storage and binding do not prove runtime delivery.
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

- 2026-12-03 09:57: Keep focus on the saved plugin checkbox when its name loads. (authoring-run/2843eebf-3600-483e-b02d-b052743946d5 - 15ce5c6f7227f1926d85cb358372ef2f9fd0e706)

- 2026-12-03 08:19: Preserve pending plugin load. (authoring-run/61e3aebc-6430-4e52-853a-60647b5d584f - 5774ef656fc3eccc4e6da0278a9902f96c4ed930)

- 2026-11-30 14:02: Protect proxy drafts. (authoring-run/0ffb8917-a4a3-4954-a4dc-804964e58b67 - e49236002a17ef0283e34cef99c6c966cd7a58b1)

- 2026-11-29 19:35: Selection freshness and cleanup polls. (authoring-run/4d4edc1f-7036-4717-b1fd-1dc18806010a - f2fd88d2be10fad32a68b461af4e4e144b431f8c)
- 2026-11-25 03:23: Version notices. (authoring-run/d934978e-9431-406a-9237-dbffc2d7d88b - 6850c03bd0f10b154eed337d8598417d53b62499)

[Console Agent editing documentation history](agent-editing/history.md) preserves the older dated entries.
