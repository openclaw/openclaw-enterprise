---
kind: reference/driver
---

# PluginDriver contract

## Overview

`PluginDriver` supplies a curated catalog, policy capabilities, and policy
validation for an Agent Harness. OpenClaw Control Plane (OCC) owns Agent
selections, authorization, and Agent revisions.
Compute owns native installation, runtime connections, readiness, activation,
and retirement. Bundled startup code also translates selected policy into native
configuration; those helpers are not methods on the exported Driver interface.

An Installation can enable both bundled Plugin Drivers. The Driver's `harnessId`
identifies its catalog. OpenClaw uses `occ-plugin` in either execution mode.
Dedicated Codex uses `codex-plugin`. Omitting the setting permits plugin-free deployments. External Plugin Driver packages
are not selectable. See [Driver selection](selection.md) and the
[Agent plugin reference](../agent-plugins.md).

## Interface

### Package import

The optional `inspectPackage(archive, marketplaceEntry?)` reads package metadata and skill files without executing the package. It returns the effective components, omitted declarations and a content digest. OCC authorizes and stores the release in the destination Namespace. For hosted servers, the Driver derives connection settings from that published release and checks each selected source against its template. See [Agent plugins](../agent-plugins.md#current-support).

### Selection and catalogs

The [shared interface](../../../packages/contracts/src/drivers/plugin/index.ts) exposes:

- `policyCapabilities`: supported default/tool enablement, approval modes, and
  reviewer arrays per scope, plus the JSON Schema for `driverPolicy` fields.
  An empty reviewer array means explicit selection is unsupported at that scope.
  `policyScopeByPlugin` limits each catalog entry: `enablement_only` exposes its
  master switch; `tool_human_approval` also permits `all_actions` or `none` on
  individual selected tools. Unlisted entries use Driver-wide capabilities.
  The next deployment applies saved selections.
- `validatePolicies(selections)`: validate requested policy without installation
  or authenticated discovery. OCC calls this before save and deployment admission.
- `validatePlacement(selections, harness, computeImplementation, credentialRuntime)`
  (optional): check whether the selected packages can run on this Harness and
  Compute Driver. OCC passes the Sandbox implementation as `sandbox` and reports
  eligible managed credential selections as `stagedPluginIds`. The shared
  `gateway` field remains in the interface and OCC passes `undefined`. The
  Plugin Driver can refuse placements that cannot deliver its credential. OCC
  checks placement on save and deployment.
- `hostedAccountRequests(selections)` (optional) returns exact GET and POST destinations for the enabled hosted plugin workflow. OCC binds each request to the existing managed PAT and its model route, which every process in the Sandbox can use on OpenShell. The Driver receives the saved selections without credential material. See [Codex hosted requests](codex-plugin.md#hosted-requests-with-a-managed-pat).
- `describeDeployment({plugin, selection, connections})` (optional) returns
  [deployment requirements](../../../packages/contracts/src/drivers/plugin/deployment.ts)
  for one admitted catalog identity. The OpenClaw Driver accepts
  `{catalog: "driver", pluginId}`. Its `installation` tools name the Gateway or
  Harness, the material to install and the selected tools. Any plugin can declare
  network requirements for installation or invocation, with HTTP or MCP request
  restrictions where needed. Each configured credential names its source,
  environment and tool IDs under `credentials[requirement][connection]`.
  Its `requests` list pairs each eligible invocation's `networkRequirementId`
  with `presentation.header`. For example, a client that sends a Bearer token
  declares `authorization`. For hosted requests that share a model account,
  OCC uses the header approved by the model preset. See the
  [Credential Proxy contract](credential-proxy.md#properties). Network
  requirements not referenced by a credential connection need no credential,
  including requests to a different path on the same host. Discovery can be
  public or authenticated. For example, Google public discovery uses separate
  GET paths without injection, while Slack MCP tool discovery uses its account.
  An empty connection map preserves an unconnected slot. A credentialless plugin
  declares no slots.
- `credentials` (optional): credential slots for plugins that use an Agent's
  [credential sources](../credential-sources.md). The Driver receives only source
  metadata that OCC authorized, never credential values.
  OCC passes `choices(sources, templates)` qualified ready Namespace Sources whose
  metadata the caller can read; the Driver filters them for slot compatibility. Namespace
  catalog discovery and saved-Agent capabilities return these choices in
  `credentialSlots`. A saved slot can separately report `boundSourceId` after OCC
  validates the current Driver release, selection, Source, Template and Agent grant;
  this does not make that Source caller-selectable. A caller needs exact Source
  `operate` when saving a new selection or discovering tools for a new connection.
  `selectedBindings({pluginId, selection})` reports Source IDs keyed by requirement
  and connection. The OpenClaw Driver uses the `default` connection for each
  selected slot. OCC uses these IDs to authorize and resolve each Source before
  it asks the Driver to validate the selection or describe deployment.
  `validate(selections, sources, modelSourceId, templates)` checks the reviewed release and
  slot and refuses the Source that authenticates the model. OCC checks the
  [Template and consent](../credential-sources.md#bind-a-source-to-an-agent) for
  credential-bearing requests.
- `validateAgentConfiguration(selections, configuration)` (optional): check
  selections against the Agent's Configuration values at Agent create and
  update, provisioning, and deployment, which checks again because a
  Configuration save does not know its Agents. A `ConfigurationHarnessError`
  naming the setting becomes `400`; other refusals get fixed text.
- `listCatalog(context)`: read the catalog for a Namespace, Agent, Harness,
  native Configuration, and abort signal.

Catalog entries contain `id`, `name`, and `tools`. `tools:null` means unknown;
`tools:[]` means the observed inventory was empty for that read. Each tool has
an opaque `id`, `name`, and `ownerId`. Description, availability, and safe
unavailability reasons are optional metadata; `destructive` and `writes`
annotations are also optional. Missing classifications mean unknown. A Driver can set
`selectableWithoutTools` when selection is allowed despite an unknown inventory.
An entry does not grant access, select a plugin, or prove the policy can run.

Optional `logoUrl` supplies a public HTTPS presentation image. Bundled Codex reads
`release.interface.logo_url`, then `composer_icon_url`; missing or invalid URLs
are omitted. Console loads these images without PAT/account headers or referrers,
and shows initials if an image fails. URLs may expire and are never copied into
Agent selections. Console CSP permits HTTPS images while retaining same-origin
scripts and connections.

Optional `websiteUrl`, `privacyPolicyUrl`, and `termsOfServiceUrl` provide public
HTTPS links in plugin details. An unavailable entry can include `unavailableHelp`
as `{label, url}`. Discovery pages can include `setup: {message, links}`, where
each link has the same shape. The selected Driver owns these explanations and
destinations; Console renders them without vendor-specific setup logic. This
metadata never enters Agent selections and does not verify app connections,
grant access, or configure credentials. Connection verification and deployment
gates are not part of this metadata contract.

Authorized `GET /installation` exposes each enabled catalog's Harness, Driver identity and policy capabilities. See the [capability response](../agent-plugins.md#discover-policy-controls).

There is no exported install, enable, policy-translation, or preparation method.
The optional _backend reader_ in bundled Codex is different from the required
`listCatalog` method: without that reader, an explicit catalog call fails, but
saving Agent selections and deploying supported selections can still use the
Agent runtime's discovery path.

Two optional methods serve pre-Agent discovery: `discoverCatalog({accessToken?,
cursor?, q?}, signal?)` returns `{plugins, nextCursor, setup?}`, and
`getCatalogPlugin({accessToken?, pluginId, discoveredMcpToolNames?}, signal?)` returns plugin details. Here
`pluginId` is the opaque `remoteId` from a discovery entry; the entry's `id` is
the stable selection key. The HTTP routes are `POST /namespaces/:namespaceId/agents/plugins`
and its `/details` child. Include the target `harnessId` in each request.
OCC resolves the catalog before it reads a credential. The selected Driver reports
`pluginDiscovery.credential` in Installation capabilities as `required` or `none`.
When required, provide `credentialSource: {kind: "credential_source", namespaceId, id}`
for a ready Codex account Source in that Namespace. For credential-free discovery,
omit it. Managed MCP details instead require `managedConnection: {slot, sourceId}`;
OCC checks caller Source `operate` or, for saved discovery, the verified saved
binding and Agent grant before using it. The supported slot flow accepts only
TokenService Sources. An MCP bearer must contain visible ASCII without spaces or control
characters.

For managed MCP, OCC lists upstream tool names through its credential-authorized transport, then passes `discoveredMcpToolNames` to the selected Driver without the bearer. The Driver returns the catalog entry and omits names that cannot map to distinct reviewed OpenClaw aliases. OCC rejects tools that are duplicated, absent from the upstream inventory, or owned by another plugin.
For details, provide `pluginId`; for catalog discovery, supply `q` (up to 1,024 characters) or
`cursor` as needed. Keep the same query while paging.

Both pre-Agent routes require Agent `create` in the Namespace. OCC authorizes the
exact Source, resolves fresh material through its owning TokenService, and rechecks
access and Source state before dispatch. Hosted Codex discovery passes the
credential and trusted account metadata to the PluginDriver only in server
memory. Managed MCP discovery keeps the bearer in OCC's transport and sends the
Driver only discovered names. Refresh remains with TokenService.
A wrong-Namespace reference returns `400 INVALID_REQUEST`; a missing or non-ready
Source returns `409 RESOURCE_CONFLICT`, and denied Source access returns `403`.
For details of an ID that a bundled catalog (`occ-plugin` or the curated
`codex-plugin` catalog) does not offer, the Driver throws the `unknownPlugin`
refusal that admission uses. OCC returns `400 INVALID_REQUEST` that names the ID
and, if the ID only omits the version, the versioned ID. Hosted Codex discovery
does not recognize unknown IDs: a provider error returns the unavailable
discovery error.

Discovery does not store catalog results and returns `Cache-Control: no-store`.
Authorization denials emit `authorization_denial` audit events.
The controller signals the selected Plugin Driver when the HTTP client
disconnects during a catalog or detail request for a new or saved Agent.
Credential values do not appear in catalog responses or audit events; responses
that echo a credential are rejected. A missing PluginDriver method reports
unsupported discovery. These methods do not require an existing Agent,
plugin installation, or runtime connection.
See [bundled selection and catalog setup](plugin-bundled.md#selection-and-catalogs).

## IAM

OCC authorizes the exact Agent operation. Reading or changing Agent selections
does not grant provider access, plugin permissions, or approval to perform a
plugin action. Plugin approval settings are separate from platform IAM, workload
isolation, and the external provider's authentication. Runtime Plugin
credentials use admitted [Source bindings](../credential-sources.md#bind-a-source-to-an-agent).
Keep credential values and native command output out of startup diagnostics. The Driver supplies no sandbox,
egress grant, filesystem grant, approval service, OAuth interface, or IAM hook.
See [Agent plugin permissions](../agent-plugins.md) and [authorization](../authorization.md).

## Lifecycle

### Preparation and security

Trusted startup creates the selected bundled Driver and validates its configuration.
The shared interface has no startup, shutdown, or uninstall operation. Saving an
Agent's requested plugin map validates supported policy, but does not perform
authenticated catalog discovery; saved entries remain readable even if the original Driver is unavailable. An Agent revision with
nonempty selections records the selected Driver's ID and implementation and the
requested IDs and policies, not credential values or native release metadata.

At runtime, Compute and the bundled preparation helpers resolve current native
metadata, translate supported policy, and apply it to the specified Agent revision
before declaring readiness. Nonempty selections cannot start with a missing,
changed, or Harness-incompatible Driver. Agent save, provisioning and deployment
refuse a Harness the Driver cannot run (`400`): bundled OpenClaw plugins need an
OpenClaw Harness, bundled Codex plugins require a dedicated Codex Harness.
An unsupported policy or unsafe native configuration prevents startup or leaves
the version unready. Retries reuse the
requested IDs and policy; they may resolve a newer curated release at that later
startup. Saving a selection is not evidence that it can start.

Only two recognized native outcomes can become optional plugin warnings:
`PLUGIN_INSTALL_FAILED` and `PLUGIN_AUTH_REQUIRED`, attributed to the requested
`pluginId`. They contain no native output or credentials. Other discovery,
configuration, policy, transport, cancellation, or malformed-response errors
remain startup failures. See [bundled preparation and security](plugin-bundled.md#preparation-and-security)
and [Compute startup warnings](compute.md#plugin-startup-warnings).

## Limits

### Native mappings and limits

- A catalog entry does not guarantee that its policy can be enforced by a given
  Harness. The current bundles reject policy they cannot represent; see the
  [native support table](plugin-bundled.md#native-mappings-and-limits).
- Callers cannot choose arbitrary sources or versions. SSH Compute rejects every
  nonempty plugin map; an empty selection remains supported for its embedded Harness.
- Agent enablement does not manage account-wide installation. A disabled
  selection can remain installed while its execution is blocked locally.
- A catalog response, rendered configuration, or direct MCP call does not prove
  native Agent execution. See [current mappings](plugin-bundled.md#native-mappings-and-limits); the
  [feature matrix](plugin-matrix.md) preserves an older review snapshot.

## Troubleshooting

| Symptom                                                           | What to check                                                                                                                                                       |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A catalog call fails                                              | Check that the selected Driver matches the Harness. Bundled Codex also needs its optional controller catalog reader configured for this method.                     |
| A saved selection will not deploy                                 | Confirm the same Driver is still selected, the Harness is supported, and its native policy can represent the whole requested selection.                             |
| Startup reports `PLUGIN_AUTH_REQUIRED` or `PLUGIN_INSTALL_FAILED` | Check the selected plugin and its Harness/provider access. Other startup errors are not translated into these warnings; consult the selected backend's diagnostics. |
| A disabled plugin still appears installed                         | Installation and Agent-local execution are separate. Check effective Agent configuration and policy before treating the plugin as enabled.                          |

## Implementations

- [Bundled OpenClaw and Codex Drivers](plugin-bundled.md): `occ-plugin` serves
  OpenClaw in either mode and `codex-plugin` serves dedicated Codex.
- [PluginDriver feature matrix](plugin-matrix.md): historical capability review
  with pinned source evidence.

## Related

### Source and verification

- [Bundled Driver source](../../../apps/controller/src/drivers/plugin/index.ts), [runtime translator](../../../apps/controller/src/drivers/plugin/runtime-translator.ts), and [trusted selection](../../../apps/controller/src/composition/installation-config.ts)
- [Agent plugin runtime flow](../../flows/agent-plugins.md), [deployment](../../guides/deploy.md), and [verification guide](../../testing/plugins.md)
- [Implementation proof requirements](../../../specs/plans/16-plugin-driver.md#verification)
