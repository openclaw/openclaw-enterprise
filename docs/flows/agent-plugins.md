---
created: 2026-09-08
updated: "2026-12-16"
last_updated_session: "authoring-run/9fcdbd87-f05f-4448-8059-ab34026bd215"
---

# Agent Plugin Deployment Flow

## Overview

Deployment pins selections, Driver and policy. Harnesses own tools and approvals.

## Entry Points

`apps/controller/src/index.ts:createFastifyApp`

- Trigger: Save `plugins`, then deploy.
- Requires Agent permission and compatible PluginDriver.
- Source: [HTTP handlers](../../apps/controller/src/index.ts),
  [OpenClawController](../../packages/occ/src/controller.ts), and
  [bundled PluginDrivers](../../apps/controller/src/drivers/plugin/index.ts).

## Flow

```mermaid
graph TD
  U0["Review and publish a plugin"] -->|Check publication permission| U1["Store release by scope and digest"]
  U1 -->|select| A
  D0["Request discovery"] -->|Create| D1["Authorize Agent create"]
  D0 -->|Saved| E0["Authorize Agent read/update"]
  E0 -->|no credential| D6
  E0 -->|bound| E1["Caller and Agent operate"] --> D6
  E0 -->|managed MCP| M0["Check current Source or verified Agent binding"] --> D5
  E0 -->|credentialSource| E1
  D1 -->|stored source or managed connection| D2["Caller Source operate"] --> D6["Select Harness catalog"]
  D1 -->|no credential| D6
  D6 -->|Namespace| D3["Check Namespace read and combine both scopes"] --> D5
  D6 -->|public MCP| M1["List tools without credentials"] --> D5
  D6 -->|unsupported| D7["Unsupported"]
  D6 -->|credentialless catalog| D4["Call PluginDriver"]
  D6 -->|TokenService Source| D9["Check Source and owner, then resolve"]
  D9 -->|success| D10["Recheck authority, source and catalog"]
  D10 -->|allowed and connected| D4
  D9 -->|canceled or failed| D12["Stop"]
  D10 -->|denied or disconnected| D12
  D4 -->|disconnect| D8["Cancel hosted reads"]
  D4 --> D5["Return metadata"]
  A["Authorize selected Sources and validate slots"] -->|valid| S["Save Agent selections"]
  A -->|unsupported| Y["Reject write"]
  S --> B["Resolve current Template and qualify deployment"]
  B -->|unsupported credential policy| Y
  B -->|qualified| R["Reconcile saved revision"]
  R -->|OpenClaw skills| U2["Mount skills on Gateway"]
  R -->|Codex via occ-plugin| U3["Install local skills and selected MCP servers"]
  U3 -->|verified| I
  U3 -->|mismatch| X
  U2 -->|native skill discovery| I
  R -->|direct requests| L
  R -->|OpenClaw MCP| K["Project worker MCP and Gateway tool selections"]
  K -->|managed| L["Sandbox applies account and tool request policy"]
  K -->|public| I
  L --> I
  R --> C["Validate native metadata; grant selected plugins"]
  C --> D["Attempt selected installs"]
  D -->|install rejection or auth required| E["Disable failed selections; collect warnings"]
  D -->|success| T["Resolve owned tools; translate final app policy"]
  E --> T
  T --> F["Verify native identity and effective policy"]
  F -->|invalid or unsafe| X["Keep runtime unready"]
  F -->|verified| G["Publish current startup status"]
  G --> H["Apply matching gateway configuration"]
  H -->|dedicated| P["Apply Gateway tool policy"]
  P -->|incompatible| X
  P -->|valid| I
  H -->|embedded| I["Compute returns readiness and warnings"]
  I --> J["Worker completes deployment under live claim"]
  G -->|runtime restart| C
```

## Execution Trace

### Publish a plugin release

[Import](../../apps/controller/src/http/discovery-handlers.ts) requires Installation `administer` or Namespace `publish_plugins`.
[GitHub imports](../../apps/controller/src/drivers/plugin/github-marketplace.ts) use public repositories. The [snapshot](../../apps/controller/src/drivers/plugin/github-snapshot.ts) includes linked packages and both commits but skips nested indexes.
The [Driver](../../apps/controller/src/drivers/plugin/import-package.ts) checks [contents](../reference/namespace-plugin-releases.md#package-contents). [OCC](../../packages/occ/src/plugin-releases.ts) verifies both hashes and atomically saves the [release summary and files](../../packages/occ/src/ports/plugin-releases.ts) with the audit record. Overlapping publications share one digest per ID. Declared versions stay immutable per scope after unpublishing.
The [endpoint check](../../apps/controller/src/drivers/plugin/import-mcp-url.ts) preserves public query options. [Credential routes](../../apps/controller/src/drivers/plugin/managed-catalog.ts) cover every query on the approved path.
The [directory](../../apps/controller/src/console/plugin-directory.mts) lists publications. [Details](../../apps/controller/src/console/plugin-details.mts) skip discovery. Agents see each ID once after [Harness filtering](../../apps/controller/src/drivers/plugin/index.ts). Unpublishing preserves [deployed pins](../../apps/controller/src/worker/revision-inputs.ts).

**Used by** groups [readable Agents](../../packages/occ/src/agent-queries.ts) in the selected Namespace by enabled draft plugin ID, excluding deleting Agents. Failed reads leave publications visible.

### Credential-scoped discovery

[Discovery](../reference/drivers/plugin.md#selection-and-catalogs) requires Agent `create` or saved `read` and `update`. [`withSavedPluginTarget`](../../packages/occ/src/plugin-discovery.ts) reads Configuration once, then rechecks grants and generation after I/O.

[Hosted Codex](../reference/drivers/plugin-bundled.md#selection-and-catalogs) rejects redirects and credential echoes. [`discoveryAccount`](../../apps/controller/src/drivers/plugin/index.ts) rejects model keys. After TokenService resolution, OCC checks cancellation and rechecks grants, catalog, Source and owner before dispatch.

Enabling a release pins `releaseSha256`. Disconnecting preserves that pin.

Discovery and saved connections share `sourceId`. Null means [anonymous access](../../apps/controller/src/connections/mcp-tool-discovery.ts), including `tools/list`. Omit disconnected servers. Managed access requires Source `operate` or delegation (release, slot, Source, Template, Agent grant). OCC verifies ownership and rejects duplicate IDs (`503 PLUGIN_DISCOVERY_INVALID_RESPONSE`). Changing access clears tools. Bundles and imports share `managedMcp.approval`.

[OCC](../../packages/occ/src/oauth-template.ts) offers manual OAuth Templates permitting at least one [Driver](../../apps/controller/src/drivers/plugin/managed-catalog.ts) request.

[Console](../../apps/controller/src/console/agents/plugins.mts) stages the [popup](../../apps/controller/src/console/agents/plugin-connection.mts) Source by nonce or rechecks Agent and slot before PATCH. GET confirms attachments without saving drafts. Retry, switching accounts or Save cancels attachment.

The [picker](../../apps/controller/src/console/agents/plugin-fields.mts) shows a switch per server for multi-server plugins. Disconnecting one server removes its account and tools. Other servers keep their settings. Bulk edits apply to matching tools. Disabling a tool clears its approval.

On `409 RESOURCE_CONFLICT`, [Console](../../apps/controller/src/console/agents/plugin-discovery.mts) removes stale **Add**, preserves drafts and offers **Load plugins** (catalog), **Load tools** (connection) or **Retry tools** (details).

On saved Agents, `403` clears **Add** and tools. **Recheck access** verifies Driver, policy, release, bindings and Sources. **Recheck accounts** revisits empty slots. Both cancel discovery, clear results and preserve drafts and approvers. `409 AGENT_DELETING` blocks recovery.

`apps/controller/src/drivers/plugin/hosted-catalog.ts:catalogEntry` accepts omitted
`requires_local_executor`. `true` requires skills. Details reject unmatched
MCP/scheduled tasks. Invalid `plugin/list` stops optional stdio
`NativeCodexPluginCatalogReader`.

### 1. Validate desired state under exact-Agent authority

`apps/controller/src/index.ts:createFastifyApp`

[`getAgentForBrowsing`](../../packages/occ/src/agent-queries.ts) requires exact Agent `read`. [Create and PATCH](../../packages/occ/src/agent-drafts.ts) save `plugins`, Driver identity and audit together. Omitted selections persist. `{}` clears them. Nonempty maps replace them. Before switching catalogs, clear unknown or differently owned selections.

[`validateAgentPlugins`](../../packages/occ/src/agent-plugin-validation.ts) uses one Harness for Driver lookup and policy. [Provisioning](agent-provisioning.md) reuses it for placement. Replay and deployment recheck effective settings.

OpenClaw checks `tools.deny`, the sole `agents.entries` tool list and primary-provider `byProvider` lists together, including `*` denials and the entry’s profile and `alsoAllow`. [Gateway settings](../reference/drivers/plugin-bundled.md#native-mappings-and-limits) take priority in [`openClawPluginSettingConflict`](../../apps/controller/src/drivers/plugin/openclaw-plugin-settings.ts). Conflicts return `400 INVALID_REQUEST`.

[`validatePolicies`](../../apps/controller/src/drivers/plugin/runtime-translator.ts) detects conflicting defaults. `BundledPluginDriverBase.validate` reports `PluginPolicyValidationError` details. Other refusals stay generic. Console preserves rejected drafts.

Out-of-range **Plugin selections JSON** blocks [Save](../../apps/controller/src/console/agents/plugins.mts#L396), Agent `GET`/`PATCH` and [picker edits](../../apps/controller/src/console/agents/plugin-fields.mts#L414). The draft and [catalogs](../guides/console/configuration-plugins-and-files.md#plugins-tab) remain available.

`GET .../plugins/capabilities` requires Agent `read`/`update`. [Slot choices](../reference/drivers/plugin.md#selection-and-catalogs) require Source `read`; `boundSourceId` reports only a validated saved selection and Agent grant.

### 2. Admit an immutable plugin deployment

`packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`

OCC checks [Source `operate`, Templates and slots](../../packages/occ/src/plugin-credential-bindings.ts) on save. Deployment rechecks caller and Agent authority and intersects requests with the Template before freezing its version. [OpenShell](../../apps/controller/src/composition/openshell-credential-admission.ts) checks route conflicts before revision creation. See [provider limits](../reference/drivers/credential-proxy.md#limits).

The [Driver](../../apps/controller/src/drivers/plugin/managed-catalog.ts) omits idle servers from credentials and revisions. [Both stores](../../packages/occ/src/state/platform-state.ts) check active selections against the locked draft. MCP-only plugins require a tool. [Compute](../../apps/controller/src/drivers/compute/kubernetes/imported-plugin-delivery.ts) verifies imported digests.

- **Microsoft Graph.** [OpenShell](../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts) checks release bindings. `/**` covers every [worker process](../../deploy/runtime/openshell-direct-credentials.cjs).
- **Shared MCP.** [Compute](../../apps/controller/src/drivers/compute/kubernetes/index.ts) groups tools and assigns placeholders per server, even with one [Google Workspace](../../apps/controller/plugins/oce-google-workspace/README.md) Source.
- **Skills and MCP.** OpenClaw loads Gateway skills with [native precedence](../reference/namespace-plugin-releases.md#skill-selection). The [Codex adapter](../../apps/controller/src/drivers/compute/kubernetes/codex-local-marketplace.ts) packages bundled and imported releases. [Startup](../../apps/controller/src/drivers/compute/kubernetes/codex-imported-plugins-runtime.ts) verifies skills and tools. Public `notLoggedIn` requires matching origin and tools.
- **OpenClaw MCP.** Worker advertises selected tools. Gateway checks server, tool and policy. Hooks and cross-node calls return Code Mode results or denials. Managed servers get placeholders. OpenShell enforces tool names. OCC rejects public routes that could receive credentials.
- **Hosted Codex.** [`prepareHostedAccountRequests`](../../packages/occ/src/plugin-discovery.ts) resolves [exact paths](../reference/drivers/codex-plugin.md#hosted-plugin-requests) via OAuth or PAT. OCC rechecks Driver, selections and Source under lock. OpenShell denies `HEAD`. Codex verifies installations.

[Withdrawal](../reference/credential-sources/withdrawal.md) removes injection for that binding alone.

### 3. Deliver requested state through Compute preparation

`apps/controller/src/drivers/compute/plugin-runtime.ts:pluginRuntimeSpecForRevision`

Compute validates admitted state, Driver and Harness. Kubernetes projects the
nonsecret request. Docker uses environment variables (64 KiB maximum).

For Codex, Compute copies `appServer.approvalPolicy` to native `approval_policy`
before startup, mapping `on-failure` to `on-request`. Omission preserves native
defaults. The Codex PluginDriver requires either value for automatic reviewers
at save, provisioning and deployment. Otherwise startup cannot verify the
Gateway's choice. Configuration and Compute reject policies the Gateway refuses,
including `untrusted`.

Kubernetes ConfigMaps are immutable per version. Until redeployment,
`KubernetesComputeDriver.reconcilePluginRuntimeConfigMap` accepts older
`config.toml` files missing `[plugins._default]` (#508) or `approval_policy`
(#1995), or retaining `on-failure`. Other differences fail. OpenShell dedicated
Codex requires redeployment after upgrade.

SSH Compute rejects nonempty plugin maps and Agent default plugin approver
policies before host effects.

Initial embedded Kubernetes gateway preparation applies exact-Agent HTTPS
egress before installation. For existing gateways, `prepareRevision` avoids
duplicate Agent database access. `activateRevision` uses `Recreate`, stopping
the old gateway before installation. Version files stay private and the native
registry stays in the Agent-owned database. Docker keeps native state in the
container's private temporary home.

### 4. Prepare native runtime state and hand off readiness

`apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts:installOpenClawPlugins`

Embedded OpenClaw validates selections against its bundled catalog and policy.
Grants enter nonempty `tools.allow`, otherwise `tools.alsoAllow`; denies and profiles
remain. Tool `enabled` overrides `toolDefaults.enabled`; disabled tools emit denies.
Master disable and operator denies prevail. The supported modes
`provider_default` and `none` add no plugin review. Version-private installs use `--pin --force --no-enable`,
preserving enablement and tool policy. Preparation refreshes the registry and verifies
configuration, plugin/package identity, versions, integrity and source containment
within the install path. Verification failures keep the Gateway unready. Confirmed
install rejection disables the optional selection and removes its tool allowance
before startup.

Dedicated launchers capture [Gateway tool policy](../reference/configuration.md#gateway-tool-policy) before grants. Startup or respawn failures block readiness. Automation `plan` reserves names per turn. `add` checks caller and command-job restrictions. Policy changes require replacement after active work ends. Human permissions stay unchanged. Embedded Gateways apply Configuration policy directly. Compute validates at save and deployment admission, outside maintenance (`gateway-tool-policy.ts:validateGatewayToolPolicy`).

Codex uses `skills_search` and `skills_read` for pinned Skill Library skills. The [Gateway](../../apps/controller/src/drivers/compute/kubernetes/imported-plugin-config-maps.ts) also mounts imported skills read-only under their native `plugin:skill` names for companion reads.

Dedicated Codex [disables plugins by default](../reference/drivers/plugin-bundled.md#native-mappings-and-limits) in isolated `CODEX_HOME`.

<!-- Internal preparation threads one explicit RPC caller through these reads,
writes, reviewer checks, and no-account disablement; ordinary transport is unchanged. -->

For hosted selections, startup skips lookup if all are disabled. Otherwise it resolves enabled IDs through `plugin/search`.
`codex-plugin-stdio.ts:withCodexPluginStdio` retains fixed
`nativeErrorType`/`nativeSubErrorType` values, discarding other stderr/RPC content
and lines over 64 KiB while draining. RPC errors alone do not prove backend
installation.

`runtime-entrypoints.ts:readCodexPluginDetails` reads up to four
selections concurrently before and after installs. Batches preserve order and drain
before retries and final verification; writes stay sequential.
`codexRuntimeArtifact` uses `detail.apps`, excluding `appTemplates`.
`codexInstallPlan` validates policy and [component support](../reference/drivers/plugin-bundled.md),
then grants selected plugin IDs through `config/batchWrite` before `plugin/install`
can report authentication requirements. App/tool grants follow; plugin defaults stay
off. Bundled skills need the compatible runtime below for selected-only activation.
Install rejections or missing app authentication warn. Explicit tool policies
require `mcpServerStatus/list`'s `codex_apps` inventory; `codexAppToolSettings`
binds catalog action IDs through `_meta._codex_apps.resource_uri`. Native IDs
work. Unknown, unowned, ambiguous, or duplicate IDs fail startup.

After installation, startup rechecks catalog identity, version, apps and components
before final app/tool grants; `plugin/read` cannot inspect bundles.
`writeCodexPluginConfiguration` replaces owned plugin/app tables, enables successful
selections, disables failed/disabled plugins and unselected apps, and writes
inherited tool/account approvals from merged workspace settings. Lower-layer
descendants remain. Unspecified enablement stays unset; requirements still apply.
Failed-only apps stay disabled; disabled selections skip installation/status.

Workspace-aware readback rejects policy conflicts before readiness. Disabled apps may
retain inherited fields. Categories resolve app → global → native `true`; equivalent
values/nulls pass. Tool enablement cannot bypass categories.
`verifyCodexPluginConfiguration` rejects explicit enablement of unselected plugins;
approval-only or MCP-policy-only entries inherit the verified plugin default-off
setting. Source/account-disabled plugins remain disabled.

`runtime-entrypoints.ts:startAuthenticatedCodex` passes the admitted Harness model,
without its provider prefix, after the authentication probe succeeds; startup
policy validation reads it back.

`runtime-entrypoints.ts:verifyCodexReviewerConfiguration` checks app/link reviewers
and `configRequirements/read`. Forbidden reviewers, incompatible automatic-review
settings or conflicting model requirements block startup. Checks exclude later
workspace/session/model changes and strict review. Codex 0.156 readback omits
execution-time managed app/tool requirements; [effective-policy proof](../testing/plugins.md#current-proof-notes)
remains necessary.

`runtime-entrypoints.ts:disableCodexSelectionsWithoutChatGptLogin` disables enabled
selections and app/plugin features for API-key logins when best-effort preparation
allows authentication warnings. API-key logins cannot install remote plugins.
Startup verifies both default-off tables before handing off readiness.

For Compute-owned Kubernetes workloads, only an admitted `{pluginId, code}`
warning results from a selected OpenClaw install's normal nonzero exit, a
matching Codex `plugin/install` error, or a successful Codex install needing app
authentication. Transport loss, timeouts, signals, malformed responses,
discovery failures, and policy failures retain ordinary startup failure
behavior. Local Codex installation errors block startup.

Kubernetes Compute streams private startup status with a 65,536-byte limit.
Overflow cancels the response without retry, even for a 404/503; within the limit
those codes mean not serving. Readiness verifies workload, version, startup
instance, selection keys and warnings. Docker Codex healthchecks fail on
interrupted status bodies, preserving the transport code or original reason.

With the tool proxy enabled, dedicated Codex reads bundled skills at
`/home/node/.codex/skills/.system` without a repository broker or neighboring
credentials. Startup links `/home/node/.openclaw/plugin-skills` to
`/home/node/openclaw-runtime-assets/plugin-skills`, keeping gateway state private.

Gateway blocks failed bridges before serving and retry during turns. Startup
changes refresh effective configuration; untrusted status cannot establish
readiness or change version selections.

Compute installs status NetworkPolicies before the first dedicated gateway and
creates it only when the Agent and plugin status are ready and its Service selects
the version. Existing gateways and full runtime policies retain their activation
boundary.

The Agent and Gateway derive the app-server credential from the transport Secret, revision ID and startup ID. Gateway receives it after status matches and exclusions render. Old credentials cannot open new WebSockets to replacement Harnesses. Existing connections and access to running Harnesses remain valid. For a changed peer, the supervisor publishes non-ready, restarts only OpenClaw and rechecks peer startup, Pod, successes and failures after serving. Changed or unavailable peers trigger container restart. If OpenClaw ignores a stop signal during in-place restart and readiness returns after server closure, the supervisor repeats the signal.
For writable native-admin configuration, recovery reads the bridge baseline from
the read-only managed snapshot. A Pod-local record binds the last and pending
generated bridges to the version and snapshot hash before configuration writes.
Process and same-Pod container restarts rebuild only a matching generated bridge.
Other native edits survive; conflicting bridge edits retain the existing refusal.
An unreadable or mismatched record holds startup unready, reporting runtime
failure `peer-bridge-record` (`UNAVAILABLE`), and logs the remedy: replace the
Pod, which restores the snapshot and clears this private record.
During an outage, the supervisor reports unready. Kubernetes propagates that
state asynchronously, so the signal alone is not a per-request traffic fence.
If OpenClaw exits while the supervisor waits for its peer, the wrapper exits
for container recovery.

<a id="5-complete-revision-reconciliation" class="anchor-alias"></a>

### 5. Complete version reconciliation

`apps/controller/src/worker.ts:finalizeRevision`

Preparation failure before `activeRevisionId` commit preserves the prior pointer. After commit, activation/finalization failure retains the candidate pointer and records `REVISION_FINALIZATION_INCOMPLETE` for retry. Embedded Kubernetes replacement follows commit; the old gateway may already be stopped. The previous version remains stored without rollback or guaranteed availability.

Completion reports `REVISION_ACTIVATED` or `REVISION_ALREADY_ACTIVE`; the pointer alone does not prove readiness. Agent turns use native policy. The workspace and gateway database remain Agent-owned.

The [worker](controller-worker.md#7-defer-retry-or-stop-and-hand-off-the-next-iteration) needs a live claim to record warnings and complete. Successors recheck readiness. No receipt acknowledgment, failed-plugin shutdown or permanent failure latch exists.

## Debugging and Verification

OpenClaw model probes cap CPU-based deadlines at 600 s. CPU wait is max(PSI, throttled delta), capped by throttled periods. Missing, nonfinite or reset samples cannot prove starvation. Starvation requires over 25% CPU wait in the last 15 s without an idle 5 s stretch (`timeoutWindowMs`, `timeoutWindowCpuWaitMs`, `timeoutWindowIdleMs`).

- Check deployment status and version snapshot; `Agent.plugins` records selections. Invalid or unsupported policy preserves desired state.
- Failed startup validation keeps the candidate unready. Check catalog membership, authenticated metadata, ownership, effective configuration, packages, release drift and connector authentication; exclude credentials from logs.
- SSH Compute refusal: clear plugin maps and default approver policies or use compatible Kubernetes.
- Attribute `PLUGIN_INSTALL_FAILED` or `PLUGIN_AUTH_REQUIRED` through deployment status and admitted `pluginId`, never native logs; confirm runtime and Gateway entries are disabled.
- Verify a model-chosen plugin call. Disable the plugin and confirm another Agent stays unchanged.

## Related docs

- [Agent plugin reference](../reference/agent-plugins.md).
- [Agent plugin approvals and channel directory flow](agent-plugin-approvals.md).
- [PluginDriver selection and limits](../reference/drivers/plugin-bundled.md).
- [Controller worker](controller-worker.md).
- [Harness execution topology](harness-execution-topology.md).
- [Deployment guide](../guides/deploy.md).
- [Agent plugin testing](../testing/plugins.md).

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-16 23:35: Trace Harness reuse. (authoring-run/9fcdbd87-f05f-4448-8059-ab34026bd215 - e9559f8ead55cf021fe11564801630b0af9fd1c0)

- 2026-12-15 22:57: Trace managed request admission before Plugin deployment. (authoring-run/a075746a-72dd-488f-a764-4deb0b43e237 - 8e06d5ad9120e99ed47ac5a87894e5182d0ea842)

- 2026-12-15 02:36: Separate Plugin selection from managed deployment. (authoring-run/bdf59387-c9f9-40dd-88fe-b87c389319f0 - 107637c5b1136abe16529a8826b99575ee1709c9)

- 2026-12-14 21:33: Trace server selection and deployment for shared accounts. (authoring-run/b7245396-f1d8-478f-b43f-757d772cb4c2 - d01869112459201b5ee0c172aeda3c7b04d60434)

[Earlier entries](agent-plugins/history.md)
