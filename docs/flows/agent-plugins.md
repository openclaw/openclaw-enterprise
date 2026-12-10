---
created: 2026-09-08
updated: 2026-12-10
last_updated_session: authoring-run/3513ae71-cfd7-4f5a-9515-e37d0c00033e
---

# Agent Plugin Deployment Flow

## Overview

Deployment freezes selections, Driver and policy. Harnesses own tools and approvals.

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
  U0["Preview and publish a package"] -->|Namespace publish_plugins| U1["Store release by Namespace and digest"]
  U1 -->|select| A
  D0["Request discovery"] -->|Create| D1["Authorize Agent create"]
  D0 -->|Saved| E0["Authorize Agent read/update"]
  E0 -->|no credential| D6
  E0 -->|bound| E1["Caller and Agent operate"] --> D6
  E0 -->|managed MCP| M0["Check current Source or verified Agent binding"] --> D5
  E0 -->|credentialSource| E1
  D1 -->|stored source or managed connection| D2["Caller Source operate"] --> D6["Select Harness catalog"]
  D1 -->|no credential| D6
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
  R -->|imported skills| U2["Mount selected skills read-only on Gateway"]
  U2 -->|native skill discovery| I
  R -->|direct requests| L
  R -->|managed MCP| K["Project worker MCP and Gateway tool selections"]
  K --> L["Sandbox applies account and tool request policy"]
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

### Publish a Namespace release

[`importPluginRelease`](../../packages/occ/src/plugin-releases.ts) checks Namespace `publish_plugins`.
[`inspectPluginPackage`](../../apps/controller/src/drivers/plugin/import-package.ts) validates
[Codex files](../reference/namespace-plugin-releases.md#package-contents) at preview and publication.
Publication verifies archive and release digests, then saves immutable content and audit together.
Selection requires Namespace `read`.

### Credential-scoped discovery

[Create discovery](../reference/drivers/plugin.md#selection-and-catalogs) requires Agent `create`; catalog `credentialSlots` expose eligible readable Sources. Managed MCP details use `managedConnection` and require caller Source `operate`. Saved discovery requires Agent `read`/`update`; delegation requires a Driver-validated saved release, slot, Source and Template plus Agent Source `operate`.

`plugin-discovery.ts:withPluginDiscoveryCredential` checks caller and saved-Agent Source access. OCC passes the TokenService bearer and consent account metadata to PluginDriver after rechecking authority. Cancellation discards late credentials.

For managed MCP, `getCatalogPlugin` filters tool aliases. OCC checks unique IDs and ownership. Account changes clear selected tools. [Hosted reads](../reference/drivers/plugin-bundled.md#selection-and-catalogs) reject redirects and credential echoes. Duplicate IDs return `503 PLUGIN_DISCOVERY_INVALID_RESPONSE`.

[OCC](../../packages/occ/src/oauth-template.ts) offers manual OAuth Templates permitting at least one [Driver](../../apps/controller/src/drivers/plugin/managed-catalog.ts) request. Templates define OAuth endpoints.

The [popup](../../apps/controller/src/console/agents/plugin-connection.mts) returns the Source by nonce. [Console](../../apps/controller/src/console/agents/plugins.mts) stages it or rechecks Agent and slot before PATCH. GET verifies cross-tab attachment or uncertain PATCH results without saving other edits. Retry, account changes or Save cancel pending attachment.

On `409 RESOURCE_CONFLICT`, [Console](../../apps/controller/src/console/agents/plugin-discovery.mts) removes stale **Add**, preserves drafts and offers **Load plugins** (catalog), **Load tools** (connection) or **Retry tools** (details).

A saved catalog/details `403` clears **Add** and tools. **Recheck access** validates Driver, policy, release, bindings and Source IDs. Failure or cancellation preserves both tabs. Success hides the button. Reload plugins and tools with an eligible Source.

**Recheck accounts** checks enabled cards’ empty slots. Both rechecks cancel discovery, clear results and preserve drafts and approvers. `409 AGENT_DELETING` blocks recovery.

`apps/controller/src/drivers/plugin/hosted-catalog.ts:catalogEntry` accepts omitted
`requires_local_executor`. `true` requires skills. Details reject unmatched
MCP/scheduled tasks. Invalid `plugin/list` stops optional stdio
`NativeCodexPluginCatalogReader`.

### 1. Validate desired state under exact-Agent authority

`apps/controller/src/index.ts:createFastifyApp`

[`getAgentForBrowsing`](../../packages/occ/src/agent-queries.ts) checks exact Agent `read`. [Create and PATCH](../../packages/occ/src/agent-drafts.ts) save `plugins`, Driver identity and audit together. Omitted selections persist. `{}` clears them. Nonempty maps replace them. Clear unknown or differently owned selections before switching catalogs.

`validateAgentPlugins` checks writes against the Harness catalog and Configuration. Deployment rechecks Configuration. OpenClaw checks `tools.deny`, the sole `agents.entries` tool list, primary-provider `byProvider` lists and their combination. It refuses entries denying `*` and selections hidden by the sole entry’s profile and `alsoAllow`. [Gateway settings](../reference/drivers/plugin-bundled.md#native-mappings-and-limits) take priority in [`openClawPluginSettingConflict`](../../apps/controller/src/drivers/plugin/openclaw-plugin-settings.ts). Incompatible selections or controls return `400 INVALID_REQUEST`.

[`validatePolicies`](../../apps/controller/src/drivers/plugin/runtime-translator.ts) detects conflicting enablement defaults. `BundledPluginDriverBase.validate` maps known errors to OCC’s `PluginPolicyValidationError` guidance. Other refusals stay generic. Console preserves rejected drafts.

Out-of-range **Plugin selections JSON** blocks [Save](../../apps/controller/src/console/agents/plugins.mts#L396), Agent `GET`/`PATCH` and [picker edits](../../apps/controller/src/console/agents/plugin-fields.mts#L414). The draft and [catalogs](../guides/console/configuration-plugins-and-files.md#plugins-tab) remain available.

`GET .../plugins/capabilities` requires Agent `read`/`update`. [Slot choices](../reference/drivers/plugin.md#selection-and-catalogs) require Source `read`; `boundSourceId` reports only a validated saved selection and Agent grant.

### 2. Admit an immutable plugin deployment

`packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment`

OCC checks `operate`, Template and slot eligibility for [selected Sources](../../packages/occ/src/plugin-credential-bindings.ts) on save. Deployment rechecks caller and Agent authority, intersects reviewed requests with the Template and saves its version and policy. See [delivery limits](../reference/credential-sources.md#bind-a-source-to-an-agent).

The [Driver](../../apps/controller/src/drivers/plugin/managed-catalog.ts) derives routes and installs from releases. [Compute](../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts) verifies digests.

- **Microsoft Graph.** [OCC](../../packages/occ/src/plugin-credential-bindings.ts) intersects Graph methods and paths with Template destinations. [OpenShell](../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts) checks the binding against the release. `binary: "/**"` lets any process use the [worker reader](../../deploy/runtime/openshell-direct-credentials.cjs).
- **Google.** Gateway loads the skill. [Discovery](../../apps/controller/src/drivers/plugin/google-workspace/credential-policy.ts) stays public. [OpenShell](../../apps/controller/src/drivers/sandbox/openshell/driver.ts) maps the Provider key, passes its placeholder to `gog` through worker tool data and injects on [approved requests](../reference/drivers/openclaw-plugin.md#google-workspace-requests).
- **Imported skills.** Compute mounts Namespace releases read-only by digest. [Workspace skills can take precedence](../reference/namespace-plugin-releases.md#skill-selection).
- **Hosted MCP.** Worker advertises selected tools by digest and server. Gateway enforces policy and grants same-node execution. Hooks and cross-node calls return Code Mode results or denials. Credential Driver attaches the Source. Sandbox supplies its placeholder. OpenShell enforces tool names and rejects overlapping routes.
- **Codex.** The [Driver](../../apps/controller/src/drivers/plugin/index.ts) supplies [selected requests](../reference/drivers/codex-plugin.md#hosted-plugin-requests). Both [account presets](../../apps/controller/src/composition/model-credential-presets.ts) use `hostedAccountPresentation` for OAuth or PAT model bindings. OpenShell denies `HEAD` on hosted reads. Codex verifies native installations.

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

Dedicated launchers capture [Gateway tool policy](../reference/configuration.md#gateway-tool-policy) before grants. Startup and peer respawn hold the Gateway unready on failure. Automation `plan` reserves names for the turn. `add` checks caller and command-job restrictions. Policy changes need replacement after active work ends. Human permissions stay unchanged. Codex reads pinned Skill Library skills by name through read-only `skills_search` and `skills_read`. Embedded Gateways apply Configuration policy directly. Compute validates at save and deployment admission, outside maintenance (`gateway-tool-policy.ts:validateGatewayToolPolicy`).

Dedicated Codex disables app and Plugin defaults in isolated `CODEX_HOME`. Only selected apps, Plugins and remote Plugins can execute. See [native policy mappings](../reference/drivers/plugin-bundled.md#native-mappings-and-limits).

<!-- Internal preparation threads one explicit RPC caller through these reads,
writes, reviewer checks, and no-account disablement; ordinary transport is unchanged. -->

When every selection is disabled, startup applies default-off configuration and skips remote lookup. Otherwise startup enables experimental APIs and resolves selected IDs through `plugin/search`.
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
behavior. Provider-owned Harnesses keep their existing startup path.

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

The Agent and gateway derive an app-server credential from the transport Secret, Agent revision ID and startup ID. Gateway receives it after status matches and exclusions render. After Harness restart, the old credential cannot open a new authenticated WebSocket to the replacement; it does not revoke access to a still-running old Harness or an established connection. For a changed peer, the supervisor publishes non-ready, restarts only OpenClaw and rechecks peer startup, Pod, successes and failures after serving. Changed or unavailable peers trigger container restart. If OpenClaw ignores a stop signal during in-place restart and readiness returns after server closure, the supervisor repeats the signal.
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

- 2026-12-10 06:29: Trace destination matching. (authoring-run/3513ae71-cfd7-4f5a-9515-e37d0c00033e - aedc79c1188fcd5db8f9f59f33ccf2132ccb6d1a)
- 2026-12-10 06:20: Trace Template filtering before consent. (authoring-run/2af17701-9c3b-4834-8ea6-2938a39715b0 - 4abb0c8719d574becd4fe50d1762eaaf2479b8e9)
- 2026-12-09 21:51: Trace Graph methods. (authoring-run/8b6d0837-a237-4be9-ad37-e1b3dab849bc - 569d757e194d6b2e8c40e0f67d6e90d2b63c731a)
- 2026-12-09 21:23: Trace Graph route selection. (authoring-run/a9753e16-e10c-43ef-8b4f-516e7f94859a - 39bd510b19bd16f393f2d31fa231df38ab581410)
- 2026-12-09 20:08: Trace release declarations and executable selectors. (authoring-run/4989a010-4cd2-42b9-9750-efe06deeeed7 - 04db2d4586a55de3e643b0c9cd682ec77330007f)
- 2026-12-09 18:32: Trace OAuth endpoint selection for HTTP skills. (authoring-run/a02ece65-fb84-45f6-94ab-fc3875e572f4 - 2c527f8dfbe7a318c16b8a031f32342ed48ed23c)
- 2026-12-09 17:40: Trace account delivery for bundled HTTP skills. (authoring-run/d0906e9c-95d9-48bf-9e87-f763af0e30d8 - 3a5dc855cf4aa5dba5b8dccd2230c8bcff6bca2f)

- 2026-12-08 23:11: Trace Codex package inspection before publication. (authoring-run/320a820f-86bd-47eb-9e0e-5bbca9334a33 - 96c2c856147ef3f2f4dbc4c9f6c562ecb08924f3)
- 2026-12-07 22:26: Trace hosted requests for both Codex logins. (authoring-run/0f74a4a6-67ed-434b-b8cd-e8fefa9cebea - 5ce686733db72428e47ebf5463d77c98e08c14d5)
- 2026-12-04 03:21: Trace Google through Source admission, worker tool data and native injection. (authoring-run/376f888b-5beb-4300-99ab-3b69ed78914d - 2136eb9482898fd0f99b9f7aef72370244dc5bc6)
- 2026-12-03 18:58: Scope the Google guard refusal to legacy attachments. (authoring-run/3ed7518d-10be-4895-911d-946f23637f87 - e7b837c15f3a67ee7d0763b0266f70b1768895bf)
- 2026-12-03 22:11: Trace clean editor text after account attachment. (authoring-run/82948306-4034-48aa-8293-5d7322d6a1b3 - 87a2ede5238311aa3c85f9320687f5f271fdf774)
- 2026-12-03 16:09: Trace saved Plugin account retry checks and attachment confirmation. (authoring-run/e657edf5-a904-43b8-9284-0e81f07a4c5b - a22a0ce6feb7f9c12a8312d735d455d14a78a781)

[Earlier entries](agent-plugins/history.md)
