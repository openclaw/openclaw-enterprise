---
kind: reference/driver
---

# PluginDriver contract

**Interface contents**

- [Properties](#properties)
  - [`id`](#property-id)
  - [`capability`](#property-capability)
  - [`implementation`](#property-implementation)
  - [`harnessId`](#property-harness-id)
  - [`policyCapabilities`](#property-policy-capabilities)
  - [`computeLifecycleHooks`](#property-compute-lifecycle-hooks)
  - [`namespaceLifecycleHooks`](#property-namespace-lifecycle-hooks)
  - [`credentials`](#property-credentials)
  - [`describeDeployment`](#property-describe-deployment)
  - [`discoveryCredential`](#property-discovery-credential)
  - [`catalogKind`](#property-catalog-kind)
- [Methods](#methods)
  - [`validatePolicies`](#method-validate-policies)
  - [`listCatalog`](#method-list-catalog)
  - [`revisionSelections`](#method-revision-selections)
  - [`discoveryAccount`](#method-discovery-account)
  - [`catalogForHarness`](#method-catalog-for-harness)
  - [`discoverCatalog`](#method-discover-catalog)
  - [`getCatalogPlugin`](#method-get-catalog-plugin)
  - [`inspectPackage`](#method-inspect-package)
  - [`inspectMcpUrl`](#method-inspect-mcp-url)
  - [`validateAgentConfiguration`](#method-validate-agent-configuration)
  - [`validatePlacement`](#method-validate-placement)
  - [`hostedAccountRequests`](#method-hosted-account-requests)

## Overview

OpenClaw Control Plane (OCC) saves one Plugin Driver for nonempty selections. The Driver
offers a catalog and checks requested policies. OCC authorizes and saves
[Agent selections](../agent-plugins.md). Compute prepares the plugins and
checks readiness when you deploy the Agent.

An Installation can [enable](selection.md) either bundled Driver, both or neither.
Read `data.capabilities.pluginCatalogs` in `GET /installation` for each Driver and its
[policy controls](../agent-plugins.md#discover-policy-controls).

## Interface

[`PluginDriver`](../../../packages/contracts/src/drivers/plugin/index.ts) extends
[`Driver`](../../../packages/contracts/src/drivers/index.ts). OCC uses it for
[discovery](../../../packages/occ/src/plugin-discovery.ts),
[Agent validation](../../../packages/occ/src/agent-plugin-validation.ts) and
[deployment](../../../packages/occ/src/agent-deployment-admission.ts).

### Properties

| Property                                                                 | Requirement | Value and meaning                                                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| <a id="property-id"></a>`id`                                             | Required    | Identifies the selected Driver in the Installation.                                                                                                                                                                                                                      |
| <a id="property-capability"></a>`capability`                             | Required    | Always `plugin`.                                                                                                                                                                                                                                                         |
| <a id="property-implementation"></a>`implementation`                     | Required    | Implementation name that OCC saves with `id` for nonempty selections.                                                                                                                                                                                                    |
| <a id="property-harness-id"></a>`harnessId`                              | Required    | Names the default Harness family.                                                                                                                                                                                                                                        |
| <a id="property-policy-capabilities"></a>`policyCapabilities`            | Required    | Lists supported policy controls and the `driverPolicy` schema. For Driver entries, use the defaults unless `policyScopeByPlugin` specifies a scope. `enablement_only` exposes the plugin switch. `tool_human_approval` allows `all_actions` or `none` on selected tools. |
| <a id="property-compute-lifecycle-hooks"></a>`computeLifecycleHooks`     | Optional    | Inherited workload callbacks. Neither bundle supplies them.                                                                                                                                                                                                              |
| <a id="property-namespace-lifecycle-hooks"></a>`namespaceLifecycleHooks` | Optional    | Inherited Namespace callbacks. Neither bundle supplies them.                                                                                                                                                                                                             |
| <a id="property-credentials"></a>`credentials`                           | Optional    | Describes and validates Source bindings. Without it the Driver offers no credential slots.                                                                                                                                                                               |
| <a id="property-describe-deployment"></a>`describeDeployment`            | Optional    | Maps a catalog ID, selection, connections and optional release to [tool, workload, network and credential requirements](../../../packages/contracts/src/drivers/plugin/deployment.ts). Without this function OCC refuses staged plugin credentials.                      |
| <a id="property-discovery-credential"></a>`discoveryCredential`          | Optional    | Defaults to `required`. With `none`, omit the discovery credential.                                                                                                                                                                                                      |
| <a id="property-catalog-kind"></a>`catalogKind`                          | Optional    | Defaults to `default` for the Driver catalog. With `combined`, OCC adds readable imported releases to the first page.                                                                                                                                                    |

### Methods

| Method                                                                       | Requirement | Caller and behavior                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <a id="method-validate-policies"></a>`validatePolicies`                      | Required    | Checks selections, default approvers and any imported releases. Rejects unsupported policy without installation or authenticated discovery.                                                                             |
| <a id="method-list-catalog"></a>`listCatalog`                                | Required    | Lists entries for the supplied Agent, Namespace, Harness and Configuration. Accepts an abort signal. Hosted Codex needs its native reader for this call.                                                                |
| <a id="method-revision-selections"></a>`revisionSelections`                  | Optional    | Omits draft-only settings before OCC grants credentials and records the revision. Without this method, the revision uses the saved selections.                                                                          |
| <a id="method-discovery-account"></a>`discoveryAccount`                      | Optional    | Required for credentialed catalogs. OCC advertises discovery only when the Driver can qualify an account before token resolution.                                                                                       |
| <a id="method-catalog-for-harness"></a>`catalogForHarness`                   | Optional    | Recognizes plugin IDs, checks authorized release summaries and reports policy controls for the Harness and mode. `undefined` means unsupported. Without this method, OCC uses the default Harness and policy controls.  |
| <a id="method-discover-catalog"></a>`discoverCatalog`                        | Optional    | Searches the Driver's catalog. Imports-only listing skips this call.                                                                                                                                                    |
| <a id="method-get-catalog-plugin"></a>`getCatalogPlugin`                     | Optional    | Lets OCC fetch details by ID, optionally with a release, slot and discovered tool names. Without it HTTP details are unavailable.                                                                                       |
| <a id="method-inspect-package"></a>`inspectPackage`                          | Optional    | Inspects an archive and optional marketplace entry. Without it OCC cannot import packages.                                                                                                                              |
| <a id="method-inspect-mcp-url"></a>`inspectMcpUrl`                           | Optional    | Validates an HTTPS server and returns one credential-free package descriptor. No server connection occurs during inspection.                                                                                            |
| <a id="method-validate-agent-configuration"></a>`validateAgentConfiguration` | Optional    | Checks selections against Agent Configuration values. When present, OCC repeats the check at deployment because Configuration can change after save.                                                                    |
| <a id="method-validate-placement"></a>`validatePlacement`                    | Optional    | Checks Harness mode, Compute and credential delivery. OCC passes the Sandbox, an undefined `gateway` and eligible `stagedPluginIds`. OCC checks Harness compatibility for nonempty selections even without this method. |
| <a id="method-hosted-account-requests"></a>`hostedAccountRequests`           | Optional    | Uses saved selections and an authorized catalog search to resolve exact GET and POST paths. OCC adds these [hosted plugin requests](codex-plugin.md#hosted-plugin-requests) to the model binding.                       |

### Package import

The OCC Plugin Driver inspects packages without running their code.
Preview and publication require Installation `administer` or Namespace `publish_plugins` for the target scope. Selecting a [published release](../namespace-plugin-releases.md) requires `read` on the Agent’s Namespace.
Use `"catalog": "namespace"` to list imports from both scopes. Use `"catalog": "combined"` to include compatible bundled plugins. Before creation, also supply `harnessId` (`openclaw` or `codex`). Use an optional `q` and omit credentials and cursors. Use the returned catalog ID as `pluginId` for details. Clear existing selections before switching Drivers. See [server bindings](../namespace-plugin-releases.md#hosted-mcp-servers).

### Selection and catalogs

The Console picker requires both `discoverCatalog` and `getCatalogPlugin`.
Each HTTP route works independently. A Driver with only one method can serve
that request. The other route returns `501 NOT_IMPLEMENTED`.

For a new Agent, read `pluginDiscovery.catalog` and `pluginDiscovery.credential` in the Installation's `pluginCatalogs`.

For managed MCP tools, use `pluginPolicies.managedMcp.approval` on the chosen catalog or `managedMcp.approval` on the saved Agent’s capabilities. The same modes apply to bundled and imported servers. OpenClaw offers `all_actions` and `none`. Codex returns an empty list. You can still select tools on either Harness.

For a saved Agent, `GET /namespaces/:namespaceId/agents/:agentId/plugins/capabilities` returns `catalog` and `discoveryCredential`. When browsing is unavailable, check `discoveryUnavailableReason`.

- `credential_required` indicates a missing or unready account Source.
- `incompatible_credential` indicates that the Driver cannot use the bound Source.
- `unsupported` indicates that the Driver or execution mode does not support discovery.

For credentialed catalogs, OCC uses the Driver's `discoveryAccount` to check Source metadata. OCC checks permissions and the Source again on each request. Discovery preserves selections, returns `Cache-Control: no-store` and cancels work on disconnect.

- Before creating an Agent, send `harnessId` to
  `POST /namespaces/:namespaceId/agents/plugins`. Keep the query `q` (up to 1,024
  characters) unchanged when passing `nextCursor` as `cursor`.
- For details, append `/details` and send both `harnessId` and `pluginId`. For native Codex plugins, use `remoteId`
  here. Save selections by `id` and keep tool IDs unchanged.
- For a saved dedicated Agent, use `/agents/:agentId/plugins` under the same
  Namespace. OCC resolves its Harness.

`tools: null` means the inventory is unknown. Check `selectableWithoutTools`.
An empty array lists no tools in this response. For a Model Context
Protocol (MCP) [slot](#credential-slots), request details with `managedConnection`
to discover tools. Missing `writes` or
`destructive` annotations mean unknown. Treat public HTTPS links, setup hints and availability messages as display information. OCC excludes them from saved policy.

### Credential slots

OCC passes only authorized Source metadata to slot operations that need it. These operations receive no credential values. OpenClaw rejects the model Source for a managed plugin slot.

Optional `credentials.credentialRequests(pluginId, slotId)` declares the API requests for
a manual OAuth slot. Return `undefined` for other slots. OCC offers browser
sign-in when the [Template](../connection-templates.md#create-a-template)
permits at least one declared request. For browser OAuth, read the issuer,
authorization URL and token URL from `oauthMetadata`.

A Bearer slot can also accept an enrolled Google workload identity or
[JWT Bearer Source](../credential-sources/jwt-bearer.md#use-the-source-on-an-agent).
Match host, port, path and method. JWT Bearer requests must also match the
signing Client’s approved Template version. If a manual OAuth destination
omits `methods`, only Plugin-declared HTTP operations qualify.

For managed MCP, a service account needs explicit `POST` approval for the
server endpoint. Check the approved methods on each discovery request and
review the [MCP transport limits](credential-proxy.md#limits).

The optional `credentials` object has three required operations.

- `choices` filters readable, ready Sources for `credentialSlots`. A saved
  `boundSourceId` can identify a verified binding outside those choices.
- `selectedBindings` reads the plugin ID and selection. It reports Source IDs
  by requirement and connection before OCC checks access.
- `validate` checks bindings against metadata after OCC authorizes the Sources.

Optional `mcpToolDiscovery` identifies the reviewed endpoint for a slot.
OCC supplies a Source and Template for authenticated discovery or a null Source for
anonymous discovery. Both paths check the release and use the same MCP client.

OCC checks [staged connections](../../../packages/occ/src/plugin-credential-bindings.ts)
against the Source Template and checks consent for credential delivery.
An empty connection map preserves an unconnected slot. Each connection pairs
an invocation’s `networkRequirementId` with `presentation.header`.
A host match alone cannot authorize credential delivery.
See the [Credential Proxy](credential-proxy.md#properties).

## IAM

OCC checks [permissions](../authorization.md) for the authenticated caller.
Discovery requires Agent `create` in the Namespace or both `read` and `update`
on the saved Agent. OCC rechecks authority and [Source](../credential-sources.md)
state before dispatch and audits authorization denials.

- Hosted Codex requires caller `operate` on a ready account Source in the same
  Namespace. Before creation, supply `credentialSource` with `kind: "credential_source"`, `namespaceId` and `id`. Saved discovery also
  checks the Agent grant on its bound account. The Driver accepts Codex OAuth
  or a Codex PAT. A model API key cannot authorize hosted discovery.
  TokenService owns refresh. OCC
  passes the token and account metadata to the Driver in server memory. Omit
  `credentialSource` for credential-free catalogs.
- For [public MCP](../namespace-plugin-releases.md#hosted-mcp-servers), send `managedConnection` with `slot` and explicit `sourceId: null`. OCC checks public DNS and rejects redirects. If the server requires authentication, choose an account and load tools again.
- For managed MCP details, send `managedConnection` with `slot` and `sourceId`.
  Use a ready TokenService Source with a visible ASCII bearer (no spaces). OCC
  requires caller `operate`. Only saved discovery can use a verified binding
  with Agent `operate` instead.
  OCC keeps the bearer in its transport and passes discovered names to the
  Driver. OCC rejects duplicate, unknown or foreign tool IDs.

OCC rejects discovery responses that echo the token. Keep credentials out of
audits and diagnostics. Plugin approval grants no provider access.

Saving a new plugin binding requires caller `operate` on the exact Source.
With OCC-managed Native IAM, saving can grant the Agent’s service principal
`operate` on that Source. Deployment requires `deploy` on the Agent and
`operate` on each [bound Source](../credential-sources.md#bind-a-source-to-an-agent)
for both the caller and the Agent’s service principal.

## Lifecycle

The [Installation loader](../../../apps/controller/src/composition/installation-config.ts)
validates and constructs the Drivers at startup. The interface has no start,
shutdown or uninstall method. OCC checks selections at save, provisioning
and deployment. A failed check stops the operation.

The worker checks the saved Driver identity and Harness compatibility before starting the revision. A missing or incompatible Driver blocks startup.

```mermaid
sequenceDiagram
    participant A as Caller
    participant O as OCC
    participant P as Plugin Driver
    participant Q as Work queue
    participant W as Worker
    participant C as Compute
    A->>O: Save selections
    O->>P: Check policy and Configuration
    O->>P: Identify selected Sources
    O->>O: Authorize selected Sources
    O->>P: Validate bindings and check placement
    O->>O: Save selections
    O->>A: Confirm saved selections
    A->>O: Deploy saved Agent
    O->>O: Check deployment and Source permissions
    O->>P: Recheck selections against current settings
    O->>O: Save revision
    O->>Q: Queue deployment in the same transaction
    W->>Q: Claim deployment
    W->>W: Verify Driver identity and Harness
    W->>C: Prepare revision and check readiness
    alt Runtime ready
        C->>W: Report readiness and any plugin warnings
    else Runtime pending or failed
        C->>W: Report failure or pending readiness
    end
```

### Preparation and security

The revision preserves Driver identity, requested IDs and policy. Imported
releases pin a digest. A hosted Codex retry can resolve a newer curated release.
[Bundled helpers](plugin-bundled.md#preparation-and-security) translate selections
into native policy. Compute owns installation, activation and retirement.
Clearing a selection affects the next successful deployment. It leaves
account installations intact.

For workloads it manages, Kubernetes Compute can disable a selection after a
confirmed installation failure in embedded OpenClaw or hosted Codex plugins. The
[startup warning](compute.md#plugin-startup-warnings) identifies the plugin
and reports `PLUGIN_INSTALL_FAILED`. Dedicated Codex can also report
`PLUGIN_AUTH_REQUIRED` after installation. The remaining runtime must pass
readiness checks. A failed local Codex install blocks readiness.

## Configuration

In trusted Installation YAML, `drivers.plugin` is an optional array that defaults
to `[]`. See the [bundled catalogs](plugin-bundled.md#selection-and-catalogs). Supply these fields per entry and restart the API and worker after changes.

| Setting         | Type   | Requirement | Value, default, and constraints                          |
| --------------- | ------ | ----------- | -------------------------------------------------------- |
| `id`            | string | Required    | `occ-plugin` or `codex-plugin`. Each ID can appear once. |
| `configuration` | object | Required    | Driver settings. Both accept `{}`.                       |

On an [Agent update](../agent-plugins.md#request-fields), omitted fields retain their values.

| Setting           | Type   | Requirement | Value, default, and constraints                                                                                                                                                                                                                              |
| ----------------- | ------ | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `plugins`         | object | Optional    | Defaults to no selections. Supply the whole map to replace it or `{}` to clear it. Each entry needs `enabled`.                                                                                                                                               |
| `pluginApprovers` | array  | Optional    | Defaults to native routing. `[]` denies Slack approval where the Agent default applies. A supported plugin or tool list overrides it. Updates accept `null` to restore native routing. See [Slack approver users](../agent-plugins.md#slack-approver-users). |

## Limits

### Native mappings and limits

Check [current support](../agent-plugins.md#current-support) and
[native policy mappings](plugin-bundled.md#native-mappings-and-limits) before deployment.
SSH Compute rejects nonempty selections and Agent default plugin approver lists.
Saved selections remain readable if the Driver disappears. Clear them before
switching or removing the Driver. If a saved selection has `driverPolicy`,
restore the old Driver if necessary and check caller `operate` on its bound
Sources before clearing it.

## Troubleshooting

| Symptom                                  | Check                                                                                                | Recovery and expected result                                                        |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Catalog missing                          | Check the Harness and Installation capabilities.                                                     | Register its Driver and restart. Verify the catalog appears.                        |
| Discovery returns `403`                  | Check Agent and Source permissions.                                                                  | Retry as an authorized caller and confirm the catalog loads.                        |
| Discovery returns `409`                  | Check Source readiness and the saved binding.                                                        | Refresh the selection with a ready Source and reload tools.                         |
| Bundled catalog rejects an ID with `400` | Check the full ID, including any suggested version.                                                  | Retry details with the listed ID.                                                   |
| Hosted discovery returns `503`           | Check provider connectivity and the response error code.                                             | Retry after recovery and verify the entry loads.                                    |
| A saved selection will not start         | Compare the revision’s Driver identity and Harness with the configured Driver. Check policy support. | Restore the matching Driver or update the selections. Deploy and verify readiness.  |
| A deployment reports a plugin warning    | Check the named plugin's installation and account access.                                            | Correct the failure and redeploy. Confirm the warning clears and exercise the tool. |

## Implementations

- [OCC](openclaw-plugin.md) (`occ-plugin`) supports embedded OpenClaw Diffs and dedicated OpenClaw or Codex packages on Kubernetes.
- [Codex](codex-plugin.md) (`codex-plugin`) serves dedicated Codex Agents.

## Related

### Source and verification

- [Bundled catalogs](plugin-bundled.md) and [historical feature matrix](plugin-matrix.md)
- [Bundled Driver source](../../../apps/controller/src/drivers/plugin/index.ts) and [runtime translator](../../../apps/controller/src/drivers/plugin/runtime-translator.ts)
- [Agent plugin runtime flow](../../flows/agent-plugins.md), [deployment](../../guides/deploy.md) and [verification guide](../../testing/plugins.md)
- [Implementation proof requirements](../../../specs/plans/16-plugin-driver.md#verification)
