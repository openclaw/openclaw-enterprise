---
created: 2026-08-31
updated: 2026-12-17
last_updated_session: authoring-run/c5afca55-17e7-4954-94b6-33a81391e219
---

# Agent Workspace Files Flow

## Overview

OCC privately stages `AGENTS.md`, `SOUL.md`, `IDENTITY.md` and `USER.md`.
Compute prepares storage. The execution provider
[initializes it before activation](../reference/drivers/kubernetes-compute/storage-and-credentials.md#shared-contracts-and-the-codex-implementation).
OCC authorizes live access for the exact active Agent through its private
Envoy endpoint. See [two-cluster routing](../testing/kubernetes.md#two-cluster-validation).

## Entry Points

- `apps/controller/src/index.ts:createFastifyApp` accepts initial contents through
  `POST /namespaces/:namespaceId/agents` and handles live `GET` and
  `PUT /namespaces/:namespaceId/agents/:agentId/workspace/files/:name`.
- `packages/occ/src/agent-drafts.ts:createAgent` authorizes and saves private setup.
  `packages/occ/src/agent-deployment-admission.ts:admitAgentDeployment` rechecks even completed
  setup before each revision.

[Configure Envoy, trust and network restrictions](../guides/deploy/workspace-routing.md#agent-workspace-files).
The [routing contract](../reference/gateway-routing.md) defines credentials, hostnames and CAs.

## Flow

```mermaid
graph TD
  subgraph Initial["Creation and first deployment"]
    S["Create Agent with initial files"] --> T["Authorize and stage exact-Agent input"]
    T --> U["Separate deploy request"]
    U --> V["Initialize through Compute or selected Sandbox"]
    V --> W{"Setup complete?"}
    W -->|no| X["Block execution; retain pending input"]
    W -->|yes| Y["Start runtime; activate Agent revision"]
    Y --> Z["Clear staged bytes; retain completion metadata"]
  end
  A["GET or PUT Agent workspace file"] --> B["OCC authenticates and validates request"]
  B --> C["Authorize exact Agent and resolve selected version"]
  C --> C2{"PUT: durable setup record?"}
  C2 -->|no| C3["409 RESOURCE_CONFLICT before runtime access"]
  C2 -->|yes, or GET| D["Compute derives private Agent URL"]
  D --> E["OCC reads service key and opens WSS"]
  E --> F{"Envoy authenticates OCC?"}
  F -->|no| G["503 dependency unavailable"]
  F -->|yes| H["Overwrite identity and real IP; route to Agent Service"]
  H --> I["Native gateway authorizes service identity"]
  I --> J["Native file get or set"]
  J --> K{"Result"}
  K -->|read| L["Return name and content"]
  K -->|write| M["Audit metadata and return name and size"]
  K -->|missing| N["404 NOT_FOUND"]
  K -->|unavailable| G
  K -->|write uncertain| O["Audit UNKNOWN_OUTCOME; never replay"]
```

## Execution Trace

### 1. Creation validates and privately stages the inputs

`apps/controller/src/console/agents/create.mts` prefills four textareas from
`/console/workspace-defaults.mjs` (`packages/contracts/src/workspace-defaults.ts`).
It submits their values with `WORKSPACE_DEFAULTS_ID`.
`apps/controller/src/index.ts:createFastifyApp` rejects a stale defaults identity;
`packages/contracts/src/workspace-setup.ts:normalizeInitialWorkspaceFiles`
rejects unknown names, invalid Unicode, NUL, and values above 16 KiB UTF-8.
Absent or empty maps skip private setup. See the [create limit](../reference/agents.md#initial-contents-at-creation).

`packages/occ/src/agent-drafts.ts:createAgent` checks Namespace Agent create, exact Configuration read, and binding permissions. One transaction creates the stopped Agent and a private `workspaceSetups` record for supplied keys, keyed by Namespace and Agent. Deployment creates the first Agent revision. Inputs do
not enter the Agent, Configuration, Agent revision snapshot, public response, or
metadata-only create audit. API strings are preserved; Console textareas use LF newlines.

`packages/occ/src/agent-drafts.ts:updateAgent` keeps an omitted Configuration ID.
Completed setup is rechecked when the resolved Configuration ID or execution
mode changes. Saving Gateway managed mode alone keeps both. Pending setup is
checked on each update.

### 2. Deployment initializes storage before execution

`apps/controller/src/worker.ts` reads private setup state into
`ComputeRevisionContext`. A Driver without `supportsWorkspaceSetup` returns
`WORKSPACE_SETUP_UNSUPPORTED`. The worker serializes Agent startup and passes `workspaceSetup` to Compute.

Bundled Drivers use
`apps/controller/src/drivers/compute/workspace-setup-runtime.ts:WORKSPACE_SETUP_RUNTIME`.
Kubernetes delivers an Agent-owned Secret to the workspace owner's init container
(Gateway when embedded, Harness when dedicated); Docker uses a setup container
and durable volumes; SSH uses the protected Agent directory. Provider-owned
Harnesses require the Sandbox's `validateWorkspaceSetup(harness, configuration)`:
Compute delegates validation of the relocated workspace, or returns `409` before
staging inputs. Preparation repeats this check.

OpenShell prepares its retained workspace in the Sandbox before the Harness
starts. See [managed workspace startup](openshell-managed-workload.md).

`apps/controller/src/drivers/compute/kubernetes/index.ts:harnessLaunch`
hands Sandbox the [setup identity and exact Secret reference](../reference/drivers/sandbox.md#provisioning-inputs).
After Sandbox readiness, `apps/controller/src/drivers/sandbox/openshell/driver.ts:initializeWorkspace`
verifies the Secret's Namespace, Agent and setup identity, then calls authenticated
`ExecSandbox` with a fixed initializer and JSON stdin. Contents stay out of provider
configuration, arguments and environment; remote output is discarded. The launcher
waits for completion. A workspace `flock` serializes attempts after lost
acknowledgments. The verifier uses `OPENCLAW_WORKSPACE_DIR` after relocation.

The runner validates setup identity and paths, rejects symlinks and conflicts, and
checks the pinned OpenClaw version and template digest in
`packages/contracts/src/workspace-defaults.ts`. Native setup seeds files and Git
with a temporary roster and state. Supplied files, including empty strings,
atomically replace only absent files or byte-identical stock or submitted content.
The runner repeats seeding, verifies the exact bytes, and writes
`.oce-workspace-setup.json` atomically.

Matching markers skip replay; incomplete writes revalidate. After recorded
completion, missing/mismatched markers block startup, preserving edits.
Kubernetes initializer logs can include allowlisted codes such as `EROFS`.
Temporary-directory cleanup preserves an earlier setup error.

`apps/controller/src/drivers/compute/kubernetes/index.ts:safeRuntimeFailureObservation`
reports exit 2 as `WORKSPACE_SETUP_REFUSED`; other failures retry
(`WORKSPACE_SETUP_RETRYING`). OpenShell raises `SandboxWorkspaceSetupRefusedError` on refusal,
reporting RPC status or exit/timeout only. Docker retries failures without
interrupting setup, staying unready. `checkedAt` records termination/observation time.

### 3. Activation clears staged contents and keeps completion metadata

`apps/controller/src/worker.ts` completes setup in the activation-completion
transaction only after checking the selected Agent revision ID and work claim.
`workspaceSetups.complete` removes document bytes and retains identity and
completion metadata. Drivers remove or replace private delivery bytes with
metadata.

Failed or never-deployed Agents retain pending inputs. Agent deletion removes
the setup record through `packages/occ/src/agent-termination.ts:deleteAgent`; Driver
cleanup owns runtime storage. No public endpoint reads or updates setup.

### 4. Composition configures private access

`apps/controller/src/api-startup.ts:startApi` validates the optional absolute
`OCC_GATEWAY_API_KEY_PATH` before opening the database. Production and
PostgreSQL development composition bind the selected Compute Driver to
`createWorkspaceFilesAccess`. The worker uses that key for node enrollment.

API and worker Pods load [public CA trust](../reference/gateway-routing.md#tls-and-certificate-lifecycle)
through `NODE_EXTRA_CA_CERTS` at startup. They never receive the CA signing key.

Kubernetes derives endpoints from admitted IDs and [effective routing](production-startup.md).
Drivers without endpoint support cannot serve workspace files.

### 5. OCC admits one exact-Agent file operation

`apps/controller/src/index.ts:createFastifyApp` requires a valid user
session or scoped service API key. Native Agent credentials are rejected.
`GET` requires Agent `read` and `PUT` requires `operate`.
Both session requests undergo [browser checks](../reference/agents/workspace-files.md#live-file-access).
OCC resolves the selected AgentRevision before Compute endpoint resolution. After that grant, an
Agent with no running version (stopped, never deployed, or still activating)
gets `409 RESOURCE_CONFLICT` naming the Agent and the next step.

`packages/occ/src/agent-queries.ts:getAuthorizedActiveAgentRevision` also reports
whether a `workspaceSetups` record exists. `apps/controller/src/http/workspace-files.ts`
refuses a `PUT` for an Agent without one as `409 RESOURCE_CONFLICT` before the
runtime call, without a file audit; `GET` is unchanged.

The [live file contract](../reference/agents.md#live-file-access) defines names, `PUT` bodies and size limits.
The deadline and disconnect signal cover admission and native access.

### 6. Compute resolves a route and OCC loads the current key

`apps/controller/src/composition/workspace-files.ts:createWorkspaceFilesAccess`
resolves
`wss://<hostname>[:<endpointPort>]/namespaces/<namespaceId>/agents/<agentId>`.
Helm defaults to Service DNS and port `443`. Check readiness separately.

`apps/controller/src/drivers/compute/kubernetes/index.ts:reconcileGatewayRoute`
provisions operator and Dedicated node routes. `writeGatewayDeployment`
withdraws obsolete routes before replacement. `reconcileGatewayException`
verifies ownership, revision, Service UID and rules before granting an
exception. It rechecks uncertain writes. Retries preserve predecessor node
rules. Foreign routes block repair. Verify
[live enforcement](../reference/gateway-routing.md#route-specific-exceptions)
separately.

`prepareWorkspaceNode` calls
`gateway/node-enrollment-client.ts:createGatewayNodeEnrollment` after Gateway
readiness. Each Harness kind uses an Agent-owned setup/identity Secret.
`confirmWorkspaceNodeSetup` retains `setupReceiptDeviceId` before `node.describe`.
`packages/gateway-client/src/client.ts` saves and reads back the token,
reconnecting token-only. `src/gateway/server-methods/nodes.read.ts` reports
`deviceTokenAuthenticated` from `src/gateway/node-registry.ts`, bound to the
current session and pairing generation. Promotion requires true; live
approval invalidates proof and forces reauthentication.

After OCC retains a receipt, expired status cannot trigger fresh credentials.
First reconciliation after Gateway's 20-minute retention can renew setup without
recovering its receipt (readiness TODO).
[Harness storage](../reference/drivers/kubernetes-compute/storage-and-credentials.md#harness-storage)
owns recovery. Native provisioning requires Sandbox; expired unpaired setup awaits Gateway.

- Before pairing, the Gateway admits the seven workspace and file commands,
  subject to explicit denies. `addNodeEnrollmentState` preserves
  Agent identity in the Harness PVC's `/home/node/.openclaw-node` until Agent
  deletion (mode `0700`, nonroot initializer).
- Kubernetes runs `setup --baseline`. When bootstrap is enabled, non-interactive
  setup seeds missing files with temporary state before either child starts.
  `admitRevision` selects this step for new OpenShell Codex revisions without
  private setup. Retries preserve stored commands. Failure blocks startup.
  Stop waits for setup. Under `tini`, Codex uses the managed PATH and node
  awaits pairing. Neither receives OCC's key.
- Both supervisors watch setup files. A validated change replaces the node
  group after exit. Malformed input leaves it running. Operator stop cancels
  [renewal](../reference/drivers/kubernetes-compute/storage-and-credentials.md#harness-storage).
  Until credential verification, the bridge returns bounded `NODE_NOT_READY`
  and the Gateway can retry.
- With private status, the Gateway hot-loads `file-transfer` from the Agent's
  ConfigMap. Activation polls `plugins.list` for an active plugin with an
  eight-second timeout. The SDK uses local backend `operator.read` with the
  managed password and port, or the existing client if either is absent.
  `GATEWAY_UNAUTHORIZED` fails activation with `AGENT_GATEWAY_UNAUTHORIZED`.
  Pairing and rate limits keep activation pending. Without the proxy,
  startup sets the node ID and fails if it loses it.
- Even without private status, `deploy/runtime/workspace-gateway.mts` declares
  the dedicated Codex workspace remote before startup. Reads and saves fail
  until the Harness node connects. Before replacing an older
  Gateway, [verify edits on the volume](../guides/deploy/upgrade-baseline.md#record-agent-data).
  Keep the old Pod if verification fails.
- `codexDynamicToolsExclude` preserves owner exclusions and blocks Gateway
  Pod tools (`ls`, `read`, `write`, `edit`, `apply_patch`, `exec`, `process`,
  `gateway_exec`, `gateway_process`, `terminal`, `portal`) and operator tools
  (`openclaw`, `plugins`, `gateway` self-update). `cron.triggers.enabled=false`
  blocks Gateway stream schedules and trigger scripts. Timed Codex turns
  continue. `agents.defaults.compaction.memoryFlush.enabled=false` prevents
  local reads and writes during memory flush. Codex tools run in the Harness,
  which file-transfer reaches through the node.
- For a Codex workspace-node Gateway’s `codex` and `openai` rows,
  `pinCodexProviderTransport` drops request overrides and replaces authored transports (always for `codex`) with
  `http://127.0.0.1:9`, blocking Gateway-local model access.
  Model `reasoning`, `thinkingLevelMap`, and valid nonempty
  `compat.supportedReasoningEfforts` remain. All other `compat` fields are
  stripped; specifically, `thinkingLevels` would trigger native fallback.
  [Capabilities](../reference/harness-execution.md#native-runtime-selection)
  are authored, not inferred.
- In `occ agent logs`, `runtime.gateway_settings_overridden` lists setting names only.
  The [Collector](common-logging.md#7-collector-exports-only-operational-classes) omits those names.
  Admission rejects non-list `codexDynamicToolsExclude` and non-object Codex plugin
  `config`, `cron`, `cron.triggers`, `models`, `models.providers`, or components of
  `agents.defaults.compaction.memoryFlush`. It returns `400 INVALID_REQUEST`
  naming the path without creating a revision. OCC's earlier model check returns
  the same error for non-object provider rows or `models` that are not Agent-model
  catalog lists.
- `runtime-entrypoints.ts:configureWorkspaceNodePlugins` grants default reads of
  the Harness workspace and managed skill roots. Symlinks are not followed.
  Default writes cover owner documents, memory, `skills/**`, both ClawHub lockfiles,
  `.openclaw/skill-installs/**` and staged inbound files. `file.create` preserves existing files.
  Admitted commands require path authorization. Reads above 16 MiB retain caller and node limits.

**Bounded replies on paired nodes.** Even a `boundedReplies`-only
`plugins.entries["file-transfer"].config.nodes[deviceId]` entry suppresses generated
grants and shadows display-name and wildcard (`*`) policies, including denies.
Generated grants have no supported opt-in. In a complete saved device-ID policy,
change only `boundedReplies` to `true`. [Save all Configuration `values`](../reference/configuration.md#create-read-update-and-delete)
with the generation you read as `expectedGeneration`. After deployment, match the
active revision's `configurationId` and `configurationGeneration` to the save response.

The chart supplies worker credentials/public trust; Compute installs Envoy access.
Memory uses node duplex and native file workers; index/embedding configuration
stays on Gateway. Skills uses remote discovery, reads and policy-checked dependency
installation. Hosts initialize their own image assets. Gateway Skill sources stay
local; native turns can receive temporary resource copies. See the
[ownership table](../../specs/plans/30-storage-split-integration.md#where-data-lives).
Remote channel menus remain deferred to [#241](https://github.com/openclaw/openclaw-enterprise/issues/241).

Only Harness mounts the dedicated workspace, generated images and Codex rollouts.
Rollouts retain history without guaranteeing restart recovery; see
[restart limits](../reference/harness-execution.md#isolation-and-activation).
The rest of `CODEX_HOME` stays Pod-local. External OAuth uses ephemeral placeholders
and metadata; the token service owns refresh. Codex's remote-media reader retrieves
reply artifacts before cleanup. Embedded storage is unchanged.
`KubernetesComputeDriver.verifyPersistentVolumeClaim` rejects RWX claims without
mutating them. The worker stops predecessors and suppresses their maintenance
before dedicated preparation. The [storage contract](../reference/drivers/kubernetes-compute/storage-and-credentials.md#harness-storage)
owns RWO, downtime and recovery limits. These contracts require matching runtime
images; local checks do not prove deployed acceptance.

The API reads the mounted key per operation, so new connections pick up
Secret rotation without a restart. Missing routing or keys, invalid keys,
expired deadlines, and unavailable targets fail closed. No URL or credential
comes from the caller.

### 7. Envoy authenticates and routes the native connection

`apps/controller/src/gateway/workspace-files-client.ts:requestNativeWorkspaceFile`
uses WSS with `x-api-key`, hostname and CA verification, no leaf pin, native
token or client certificate, `deviceIdentity: null` and no self-asserted scopes.

Envoy verifies and strips the key. Only the machine route supplies
`occ-workspace-files` for workspace access. It sets `operator.admin` and the
direct peer's `X-Real-IP`, strips forwarding headers and rewrites to `/`
on the local Agent Service. Labels, ownership and RBAC protect this mapping.
The [browser route](agent-native-admin.md) excludes machine identities.

Kubernetes Compute renders
[native trust](../reference/gateway-routing.md#service-key-and-native-identity)
from Installation `network.gatewayTrustedProxyCidrs`; conflicting tenant trust
settings fail deployment. `allowRealIpFallback` accepts the genuine nonloopback
OCC connection address even within a shared Pod CIDR. NetworkPolicy admits only
Envoy to the native gateway; the CIDR is not an independent authentication
boundary. Native
hello grants `operator.admin`; reads also accept `operator.read`.

<span id="8-native-file-access-returns-a-bounded-result" class="anchor-alias"></span>

### 8. Native file access limits reads to 16 KiB

`apps/controller/src/gateway/workspace-files-client.ts:requestNativeWorkspaceFile` uses Hello's
`sessionDefaults.defaultAgentId` when embedded OpenClaw composition opts in and native ownership
is `sole` with `selectionRequired: false`. Other rosters retain the explicit
`main` target; other callers retain their targets. Dedicated Codex
binds only `main` to its workspace node, so deployment refuses a roster without
it (`requireDedicatedMainAgentDefault`). No roster RPC or
additional scope is required. The client invokes `agents.files.get` or `agents.files.set`. Reads enforce the response content limit and return
`{ name, content }`; writes return `{ name, size }`. There is no list, delete,
compare-and-swap, generic RPC, chat bridge, or PostgreSQL file copy.

Certificate renewal under the same CA reaches new WSS connections without an
OCC restart. Root-CA replacement follows the
[trust rotation requirements](../reference/gateway-routing.md#tls-and-certificate-lifecycle).

Writes audit only the Agent resource, authorization action, outcome, reason
when present, and file name. If a dispatched write has an unknown outcome,
OCC returns `503 UNKNOWN_OUTCOME`, attempts the corresponding audit, and never
replays it. Cleanup closes the native client.

## Debugging and Verification

- Check revision/work status, Driver support, native release/defaults
  identity and durable workspace placement. Missing initialized storage needs
  operator recovery, not creation payload replay or completion-marker deletion.
- For stale `workspaceDefaultsId` (`409 RESOURCE_CONFLICT`), reload and resubmit
  the Console form. Verify the active revision and live content after deployment.
- First use, retry, and redeploy require
  [real-workflow proof](../../specs/plans/34-agent-workspace-files-setup.md#verification).
- For `503 DEPENDENCY_UNAVAILABLE`, check Compute routing and key mount, then Gateway,
  Certificate, SecurityPolicy, HTTPRoute, DNS, CA trust and exact NetworkPolicy peers
  before changing native auth.
- For `403 FORBIDDEN`, check Agent IAM and session headers. Native scopes cannot
  grant human IAM permissions.
- For authenticated native upgrade failures, check trusted proxies, simultaneous tokens,
  loopback real IP and native identity scopes. Never fabricate forwarded addresses.
- Confirm writes and model use with [runtime checks](../testing/README.md).

## Related docs

- [Agents](../reference/agents.md#workspace-files)
- [Kubernetes Compute Driver](../reference/drivers/kubernetes-compute.md)
- [Settings reference](../reference/settings/production.md#required-production-controller-environment)
- [Production deployment](../guides/deploy/workspace-routing.md#agent-workspace-files)
- [HTTP API](../reference/api.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-17 16:00: Refuse writes without durable setup. (authoring-run/c5afca55-17e7-4954-94b6-33a81391e219 - 538d4a9f6f92bc58b72fba023956bc053fd5d61a)
- 2026-12-09 22:00: Compare setup files byte for byte. (authoring-run/36e3bcd7-c778-42dc-8f70-15ffab503b4f - d7937fcee7e6b48fa4df56f792268e79c3415ed2)
- 2026-12-09 18:06: Explain OpenShell Codex seeding. (authoring-run/5855801a-8664-435d-9b8a-8b840c39113f - ee2e6fc13743c1af77a0e8bcae3cd8546ac0e406)
- 2026-12-07 15:44: Trace native workspace seeding before runtime startup. (authoring-run/e04df1ae-d3a5-4880-b255-807d084e26c2 - 91bb5771996ae71bedb4a115c9f8d10059a359dc)
- 2026-12-04 15:13: Trace withdrawal before replacement. (authoring-run/8d9f9ea3-1a82-4efc-9d56-6970ff58adf2 - 0f6d773fe6a8585e130985c97b363345ba0c1cbe)
- 2026-12-04 01:20: Explain exception recovery. (authoring-run/a9eaa5bf-543f-4366-8b81-2931daf9a3bc - 53b38f4d2686d0c333d73c8d863c165e8a6efad3)
- 2026-12-04 00:56: Verify routes before granting exceptions. (authoring-run/7a40b8d4-70fb-4884-96ff-56887a31038c - 5001ea325fff3e036168e6c8f48ab1a76fb4a342)
- 2026-12-04 00:48: Use effective Gateway routing. (authoring-run/26c46b6d-817a-4661-b9d5-1b263cdbcbf0 - fce5826eed04134aa78562459aac4635bbd83cdd)
- 2026-11-29 00:48: Document Codex workspace startup. (authoring-run/df0338fb-82b4-4046-bb41-db73b1341680 - 838bb8d67c3dd765727a1a47a0f68a9458e7ebd5)
- 2026-11-23 00:59: Clarify browser checks. (authoring-run/49bec6dd-1c1d-4c16-932a-ea8c0ccfdae0 - fc352442c5ac75f023ec877deeb93636e238dd33)
- 2026-11-22 09:27: Explain bounded reply policy selection. (authoring-run/50df6805-135e-42e6-a549-2a24c9b17fb8 - 1a8d9d9f46da702b830d50cc53215317d602ab4c)
- 2026-11-20 19:04: Refresh sources. (authoring-run/8a8bde8b-71de-4de5-80bf-e32f0e335c34 - 220f62d86ceb3dfc6f66dbee7c6f86cda50e5d05)
- 2026-11-20 16:54: Point to Agent draft operations. (authoring-run/1d1eaa12-f12f-4086-bf6e-c99b882c7f39 - 193c5644e642321ea5c5f626cdf1d49729637cab)

- 2026-11-11 23:39: Preserve safe initializer error codes and earlier setup errors. (authoring-run/1e3b3e18-4b6f-4cdb-b1a6-c99b3336bb19 - 707390bb16f132b70addcf3079a81bf493387712)

- 2026-11-11 09:02: Retain native effort capabilities without request overrides. (authoring-run/34b5633f-b4b7-4b67-98ff-d5b3c3ab1a6b - 9f30b1e6b9f6552865d47fedd6d0b82729bf70fb)

- 2026-11-05 00:00: Clarify enrollment limits. (authoring-run/813d3dd8-d371-45db-a6f1-d70156152311 - a23d33a4d561d0678410a993e5c10a8cddf1a720)

- 2026-11-04 23:20: Require credential possession before enrollment. (authoring-run/63c54d1f-8f48-4ab3-a707-9b0d72978728 - 24c8c7f7c2b012bd1b802be333a3420645808533)

- 2026-11-04 10:02: Document setup renewal with retained identity. (authoring-run/689059e8-4902-4d70-b7c0-56353dcc9ca3 - b927adfdaef17693496f076bfedf36afe0fccf7d)

- 2026-11-04 09:51: Refresh file-delivered setup without restarting Codex or resetting node identity. (authoring-run/c90ec001-aeb3-4f1d-b60c-04e78883528c - b927adfdaef17693496f076bfedf36afe0fccf7d)

- 2026-10-27 07:45: Resolve omitted Configuration IDs before checking Agent update topology. (Codex/01a16ff3-354f-7873-a064-92d0ff2bcf0f - 46f6f41f4763335da2512d5127e7082987df77f8)
- 2026-10-26 22:29: Point workspace setup to the version and template digest it checks. (authoring-run/f4c463b0-af6d-4850-a166-c663a7e78c64 - 855eeed7cb66c8f85b0ad9672d561bf0a825e621)

- 2026-10-26: An Agent with no running version answers `409` instead of `503`. (fix-dogfood-r51)

- 2026-10-23 13:17: Describe direct Harness inputs. (authoring-run/2c3f5532-2023-4496-954f-df02d9be44c1 - bd4948208)

- 2026-10-14: Merge current contracts with native provisioning and retained-workspace preparation. (Codex/01a13654-be66-7741-b54f-f8ae80f2d496)

- 2026-10-13 09:37: Reconcile current admission and lifecycle behavior with external OAuth custody in the accompanying merge. (authoring-run/fd902939-ed58-4508-8d33-95a863d966af - e8d39978d801e7a5a8ac7242f32035f426da94e1)

- 2026-10-12 22:30: Initial workspace files in a Sandbox are refused at save with a `409`. (fix-1144-1145b - 8aa391300)

[Agent workspace files documentation history](workspace-files/history.md) preserves the older dated entries.
