---
created: "2026-09-26"
updated: "2026-12-19"
last_updated_session: "authoring-run/c3d1cf4f-36a7-42ff-8489-d9f93bdd4c0f"
---

# Credential source lifecycle flow

## Overview

OpenClaw Control Plane (OCC) freezes [Source policies](../reference/credential-sources.md#intended-credential-flow)
in Agent revisions and prepares [delivery](../reference/drivers/credential-proxy.md#limits)
before Harness startup.

## Entry Points

- Trigger: Source lifecycle operation.
- Source: `packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`
- Source: `packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`
- Source: `packages/occ/src/agent-credential-retry.ts:pushAgentCredentials`
- Context: ready Namespace and Source permissions.

## Flow

```mermaid
graph TD
  Select["<b>OCC</b><br/>Authorize and validate Template"] --> Register["<b>TokenService</b><br/>Store Source"]
  Register --> Associate["<b>OCC</b><br/>Grant access and audit"]
  Associate --> Kind{"Template-associated Source?"}
  Kind -->|Yes| Discover["<b>OCC</b><br/>Resolve binding Template"]
  Kind -->|No, model preset| Admit["<b>OCC</b><br/>Authorize and save policies"]
  Discover --> Admit
  Admit --> Target["<b>Compute</b><br/>Create idle Sandbox"]
  Target --> Delivery["<b>Worker and Proxy</b><br/>Authorize delivery"]
  Delivery --> Ready["<b>Compute and Sandbox</b><br/>Verify policy"]
  Ready --> Activate["<b>Worker and Sandbox</b><br/>Reauthorize and start"]
  Activate --> Traffic["<b>Compute</b><br/>Verify and publish routes"]
  Traffic -->|rotation allowed| Update["<b>TokenService</b><br/>Commit replacement"]
  Update --> Notify["<b>Proxy</b><br/>Update copy or verify Provider"]
  Notify -->|delivery failed| Retry["<b>Operator</b><br/>Request retry"]
  Retry --> Preflight["<b>OCC</b><br/>Authorize selected Sources"]
  Preflight -->|authorized| Notify
  Preflight -->|ineligible or denied| Reject["<b>OCC</b><br/>Reject delivery"]
  Traffic --> Deny["<b>OCC</b><br/>Record withdrawal"]
  Deny -->|Box| Retire["<b>Operator</b><br/>Stop Agent"]
  Retire -->|Pod and copies gone| Complete
  Deny -->|OpenShell| WithdrawalTarget{"Sandbox exists?"}
  WithdrawalTarget -->|Present| Policy["<b>Sandbox Driver</b><br/>Verify reduced policy"]
  WithdrawalTarget -->|Confirmed absent| Complete
  WithdrawalTarget -->|Unconfirmed| Pending
  Policy --> Detach["<b>Credential Proxy</b><br/>Detach binding"]
  Detach --> Receipt{"Detach receipt REVOKED?"}
  Receipt -->|No| Pending["<b>Worker</b><br/>Retry pending"]
  Pending --> WithdrawalTarget
  Receipt -->|Yes| Complete["<b>Worker and Proxy</b><br/>Confirm removal"]
```

## Execution Trace

### 1. Register a source

`packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`

OCC checks `credential_source:create`, Template access and TokenService
`sourceRegistrationTypes` before [storage](token-service-static-custody.md).
OCC grants access, audits creation and returns metadata.

Startup rejects `credential_gateway` and `credential_refresh` (`packages/occ/src/backends.ts:validateOpenShellBackend`).

[Production OpenShell TokenService](production-startup.md) checks the [credential size limit](../reference/credential-sources/openshell.md#static-sources)
before importing profiles or changing Providers.

Public metadata uses a separate Sandbox rule. The [protected metadata Source](../reference/credential-sources/protected-repository-metadata.md) is retired.

`apps/controller/src/connections/jwt-bearer-issuer.ts:issueJwtBearerToken`
verifies replacement [JWT Bearer](../reference/credential-sources/jwt-bearer.md)
keys at the approved token URL before switching.

[Client registration and cleanup](connection-templates.md#2-register-and-maintain-a-credential-client)
protect secrets for confidential OAuth, JWT Bearer and GitHub App Clients.
[OpenShell](../../apps/controller/src/drivers/token-service/openshell/workspace-secret.ts)
checks Workspace and Secret IDs without reading orphaned keys.

[Browser consent](connection-templates.md#3-authorize-the-account-in-the-browser)
pins the Client and Template version. [Reconnect](../reference/connection-templates.md#reconnect-an-incompatible-grant)
if unconfigured. Both Drivers [record](../../apps/controller/src/drivers/token-service/source-metadata.ts)
account, consent and scopes. [OpenShell](../../apps/controller/src/drivers/token-service/openshell/driver.ts)
records Provider identity, then [rechecks](../../apps/controller/src/drivers/token-service/openshell/provider.ts)
Workspace, Provider and Client before [Gateway renewal](../reference/credential-sources/openshell.md#oauth-accounts).

`packages/occ/src/oauth-consent.ts:publishOAuthSource` rechecks session and authority,
then atomically saves consent, grants creator access to this Source and publishes
`ready`. Failed registrations remain unusable but removable.

For JWT Bearer, OCC checks Installation admin rights and the signing Client’s
Template. Before publication, OCC TokenService issues a token
(`apps/controller/src/backends/token-service/oauth-connection.ts:registerServiceAccount`).
OpenShell TokenService verifies the Namespace Workspace Secret’s Gateway Provider.

#### Device authorization and configuration

`packages/occ/src/device-authorization-flow.ts:createDeviceAuthorizationFlow`

OCC binds login to actor, Namespace, optional Agent and TokenService, then claims
the PostgreSQL session before polling. Publication requires Agent and Source
permissions, current session version, unexpired login and TokenService ownership.
Closing a completed session preserves the Source. Device login uses its configured role.

<a id="3-bind-and-admit-an-agent-revision"></a>

### 2. Bind and admit an Agent revision

`packages/occ/src/harness-auth.ts:authorizeModelSource`, `packages/occ/src/agent-credential-access.ts:authorizeAgentCredentialSources`, `packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`, `apps/controller/src/composition/model-credential-presets.ts:resolveModelCredentialPreset`

OCC locks `harnessAuth.sourceId` and checks readiness, owner, Namespace and permissions for the caller and Agent.

[`selectedModelProvider`](../reference/drivers/kubernetes-compute/model-provider.md#saved-model-providers)
requires a listed Template that approves the inference POST.
Browser consent must match the request, issuer and token URL.
[`compileOpenShellCredentialPolicy`](../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts)
uses the approved host and port subject to cluster exclusions. Matching plaintext requests can receive credentials.

[Direct bindings](../reference/credential-sources.md#bind-a-source-to-an-agent) require a Sandbox and separate Source.
OCC checks mode, DNS names, port 443, explicit methods, environment and route conflicts.
[Plugins](agent-plugins.md) get only matching requests. Browser OAuth requires active consent.

For direct, Plugin and model bindings, OCC intersects current and Client-approved
JWT Bearer destinations by host, port, path and method.

OCC separates [credential headers](../reference/drivers/credential-proxy.md#properties)
from [network grants](agent-sandbox-policy.md#1-admit-and-persist-desired-additions).
Both Drivers restrict protected ports. Model and direct API routes use
`binary: "/**"` without saved additions or ceiling entries.

- [OpenShell](../../apps/controller/src/composition/openshell-credential-admission.ts)
  rejects conflicting `HEAD` grants. The Proxy verifies `HEAD` denials for
  direct and Plugin `GET`-only routes, including subtree bases. Public Plugin
  discovery carries no binding.
- [Box admission](../../apps/controller/src/composition/strands-box-credential-admission.ts)
  checks Namespace, model Source and [launcher](strands-box-companion.md#managed-source-startup).
  [`supportsStockPolicy`](../../apps/controller/src/drivers/sandbox/strands-box/model.ts)
  checks requests and rejects overlapping bindings.

OCC rechecks Template versions, then Drivers. [PostgreSQL State](../../packages/occ/src/state/postgres-state.ts) locks versions through commit (`409` on mismatch). Redeploy to change approved requests or versions.

<a id="4-resolve-the-source-at-dispatch"></a>
<a id="pending-native-integration"></a>

### 3. Prepare credential delivery

`apps/controller/src/drivers/compute/kubernetes/index.ts:prepareRevisionWorkloads`, `apps/controller/src/worker.ts:configureCredentialDeployment`, `apps/controller/src/worker.ts:withStagedHandoffFence`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:configureDeployment`

Compute opens authenticated operator enrollment without model routes.
`authorizedCredentialDeployment` checks Source identity, type, TokenService, caller and
Agent access, and configured and live `repositoryAccess` (`repositoryAccessAuthorizesStagedRevision`).
It rejects pending withdrawals and unavailable Sources, recording authorized IDs in `preparedSourceIds`.

Under IAM, Namespace, Agent and claim locks, the [Worker](controller-worker.md#5-invoke-compute-while-renewing-the-live-claim)
rechecks authority and withdrawals, then calls `proxy.configureDeployment` with active binding IDs
and resolvers. It unlocks before awaiting projections. The Proxy reads the revision’s injection rules.
The Worker verifies projections and adds trusted OAuth account metadata. Resolvers recheck before
cached delivery or reads and after fresh reads. `finalizeRevision` audits IAM refusals as `authorization_denial`.

With OCC custody, Worker resolves each Source once per preparation. OpenShell delays attachment
until versions match. Static updates refresh copies with new placeholders per binding.

For [OpenShell custody](../reference/credential-sources/openshell.md), `apps/controller/src/drivers/token-service/openshell/driver.ts:resolveNativeProvider` verifies Source, Workspace and Provider identity before Proxy attaches it. `apps/controller/src/drivers/sandbox/openshell/driver.ts:prepareStagedHarness` maps its supervisor placeholder to the binding's environment and removes the internal variable before Harness startup. Dedicated OpenClaw stores placeholders in `directCredentialPlaceholders`; `deploy/runtime/openshell-direct-credentials.cjs` sets them per tool command.

Before release, Worker authenticates the Box launcher and checks projections. Box reads `credsd://api_<N>`, not launcher variables. Static tokens stay in `-material` without expiry. Box reloads renewable tokens from `-refresh`. Both files allow 64 KiB each.

On OpenShell, admission grants every Sandbox process [three OAuth](../reference/credential-sources.md#codex-account-model-requests) or [seven PAT](../reference/credential-sources/managed-static.md#codex-pat) base requests. [Enabled hosted plugins](agent-plugins.md#2-admit-an-immutable-plugin-deployment) add requests to either binding. Both use placeholders.

Sandbox rejects overlapping public routes and unsupported broad Plugin grants. [Managed MCP](../reference/drivers/credential-proxy.md) limits RPCs and tools to the approved endpoint. Proxy checks the full Git policy, allowing name-only rules for approved attached Providers. Policy request IDs combine Agent revision and Sandbox resource version.

[OpenShell Proxy](../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts) checks loaded policy and supervisor acceptance. If a ready Provider identifies another process, `getDeploymentStatus` rereads the Sandbox. A confirmed restart defers activation until recheck or [timeout](../reference/agents/deployment.md#pending-deployment-progress). Persistent mismatches fail deployment.

### 4. Activate and stop the Agent

`apps/controller/src/worker.ts:authorizedCredentialDeployment`, `apps/controller/src/worker.ts:stagedRevision`, `apps/controller/src/drivers/compute/kubernetes/index.ts:activateRevision`

Worker combines preparation and activation `preparedSourceIds`. It rechecks authority and revision at handoff and after authentication, just before [Box startup writes](strands-box-companion.md#managed-source-startup) or [OpenShell attachment and activation](../../apps/controller/src/backends/openshell/gateway-client.ts). Stop cannot recall dispatched requests.

OpenShell OAuth requires eligible custody and a Provider-version readiness receipt. Sandbox starts the Harness. Compute publishes chat and delegated browser routes after authenticated readiness and workspace-node enrollment. Pending readiness delays activation. Terminal errors fail it.

On Stop, Compute deletes the Sandbox and keeps the target until Proxy confirms removal or absence. For retained Sandboxes, Sandbox Driver removes the policy reference before Proxy detaches the Provider. Proxy retires the copy and profile after final detach. Native Providers remain until Source DELETE.

### 5. Withdraw an Agent binding

`packages/occ/src/agent-credential-withdrawal.ts:withdrawAgentCredentialSource`, `apps/controller/src/worker.ts:processCredentialWithdrawal`, `apps/controller/src/drivers/compute/kubernetes/index.ts:withdrawCredentialSource`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:removeDeployment`

OCC checks `agent:operate`, records pending withdrawal and queues work.
After reconciliation releases the Agent claim, the Worker claims it and rechecks the requester.

On OpenShell, [withdrawal](../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts) preserves independent grants and rejects overlaps. Only withdrawal accepts an older literal Plugin read without its `HEAD` denial; if kept, Sandbox adds the denial. Proxy detaches the binding from its recorded target and confirms a `REVOKED` receipt or Sandbox absence; unconfirmed removal stays pending (`DEPENDENCY_UNAVAILABLE`).

Box model withdrawal blocks new OCC HTTP chats. Direct or GitHub withdrawal leaves the model eligible. Any withdrawal blocks refresh for every Source on that revision. Cached material remains usable until Stop confirms Pod and copy removal.

A [startup copy](../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent)
keeps withdrawal pending even after Proxy detach. Compute must confirm removal.
Before clearing the active revision, the Worker locks the Namespace and Agent
and settles requests that arrived during Stop.

Before preparation, the Worker skips revoked optional Plugin, repository and direct bindings.
A pending or confirmed withdrawal for a Source in `preparedSourceIds` blocks
handoff (`DependencyUnavailableError`). Refusal does not confirm removal.
Non-repository maintenance can continue unless the repository is `retiring`.
Activation requires the model, readiness and matching OpenShell policy and Provider fingerprint.

Withdrawal preserves custody and cannot recall requests.
See the [same-name detach limit](../reference/credential-sources.md#implementation-status).

<a id="2-update-a-source"></a>
<a id="5-retire-a-source"></a>

### 6. Update or retire a Source

`packages/occ/src/managed-credential-sources.ts:updateManagedCredentialSource`, `packages/occ/src/managed-credential-sources.ts:deleteCredentialSource`

OCC checks permission on the Source. Under the admission locks, [TokenService](../../apps/controller/src/composition/token-service.ts) refuses static replacement (`409`) while a protected Box revision can receive or retain a copy. Compute checks the interceptor’s startup Secret even after a failed launch. Proxy checks managed copies. A direct receiver gets the new value on redeploy. OpenShell can replace keys during use. Changing the preset requires a separate request on an unbound Source.

#### Deliver Source updates

`apps/controller/src/composition/token-service.ts:installTokenServiceDriver`, `apps/controller/src/drivers/token-service/occ/driver.ts:updateSource`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:notifyCredentialUpdated`

Without `recipient`, Proxy updates every serving copy. TokenService checks Agent `operate` per push. One Box denial does not block others.

With OCC custody, OpenShell Proxy uses trusted Namespace placement, checks each Provider’s recipients and resource version before resolving, and rechecks before writing (withdrawal can race). For matching versions, Proxy re-lists recipients after resolution and checks authorization and serving receipts without rewriting; versionless repairs rewrite until the version changes. Earlier writes stand.

On conflict, [Box Proxy](strands-box-companion.md#renewal-after-release) rechecks authority, the refresh Secret and the token.

With OpenShell custody, TokenService updates the Workspace Provider, the Proxy checks its resource version and OpenShell updates attached Sandboxes.

Failed delivery retains custody. PATCH audits both outcomes (`503 DEPENDENCY_UNAVAILABLE`). OCC retries delivery of renewed access tokens.

#### Renew a JWT Bearer access token

OCC TokenService signs with the current key and approved Template version.
`AccessTokenGrantStore` shares scheduling, version checks and delivery with Google
workload identity. Failed exchanges preserve the token. OpenShell renews its own Provider.

#### Issue and renew a Google access token

[TokenService](../../apps/controller/src/backends/token-service/oauth-connection.ts) schedules OAuth refresh and Google impersonation.
[OCC](../../apps/controller/src/composition/token-service.ts) selects the configured JWT or GKE.
The [issuer](../../apps/controller/src/backends/token-service/google-workload-identity.ts)
verifies federation before [impersonation](../guides/console/google-workload-identity.md).
[Source reads and rotation](../../packages/occ/src/credential-source-operations.ts) report token status separately from enrollment.

<a id="6-issue-and-renew-a-github-installation-token"></a>

#### Issue and renew a GitHub installation token

[Register the Client](../../packages/occ/src/credential-client-administration.ts) for selected GitHub accounts or the installation in the configured registry; the Source references it for renewal and Agents never receive its key.

[Admission](agent-repository-credentials.md) resolves installation, repositories and permissions. Reuse requires the same Namespace, TokenService, Client and scope; one permission map covers the token and Sandboxes enforce routes.

Before issuance, [OCC checks scope](../../apps/controller/src/connections/github-app-enrollment.ts) against current grants, locks the Client before publication, and compares the reviewed policy version under lock for Console grants (removing and restoring a grant requires a new request).

- [OCC](../../apps/controller/src/drivers/token-service/occ/driver.ts) releases the DB connection before contacting GitHub; the [issuer](../../apps/controller/src/connections/github-app-issuer.ts) mints by ID or verifies installation owner before minting by name. OCC checks IDs, permissions, expiry and repository limits, attempts revocation after known refusal, and requires registration verification before retrying uncertain commits.
- [OpenShell](../../apps/controller/src/drivers/token-service/openshell/github-app.ts) records Provider ownership, Workspace Secret reference, repository IDs and permissions; OCC rechecks the version before enabling independent Gateway renewal. [Deployment](../../apps/controller/src/drivers/token-service/openshell/provider.ts) waits on temporary failures, returns `GITHUB_APP_CONFIGURATION_REQUIRED` for configuration or reauthorization failures, and permits withdrawal.

OCC scans every five seconds. [GitHub retry intervals](../reference/repository-credentials.md#token-service-lifecycle) delay minting while authorized delivery continues. Box starts renewal at half usable lifetime (45–120 seconds). Older receipts and other paths use 45 seconds. Under lock, OCC rechecks grants and limits before minting by verified ID. Short or insufficient grants defer renewal to 45 seconds, preserving usable tokens. New tokens need 60 usable seconds. Pending retries alternate with minting and can miss expiry. [Box delivery](../../apps/controller/src/composition/token-service.ts) stays pending for excluded routes. Proxy checks recipients.

TokenService saves shortened deadlines even on cancellation and closes local access before revoking expired or rejected tokens. Proxy sends an inert replacement. The Pod daemon retires the old version on receipt and denies Git and API lookups at expiry. Box may cache tokens until refresh or provider refusal.

A rejected grant blocks replacement (including manual rotation) until confirmed revocation or provider expiry plus skew, while other Sources continue. Upgrade verifiers first, drain old writers before enabling new ones, and settle rejected grants before rollback (older code can drop retry state or reject expired projections). Shutdown drains both scans before closing PostgreSQL.

OCC retries retirement after deployment-created Git Sources lose their last blocking reference, preserving manual Sources and shared Clients. Removing a Provider stops renewal; issued tokens may remain valid until expiry.

#### Retry delivery

`apps/controller/src/http/credential-sources.ts:pushAgentCredentials`, `packages/occ/src/agent-credential-retry.ts:pushAgentCredentials`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:notifyCredentialUpdated`

OCC selects unwithdrawn active-revision bindings (`sources: "all"` skips static Sources when Proxy sets `requiresRuntimeRetirementForStaticUpdate`), checks caller `agent:operate`, exact `credential_source:update`, and Agent `credential_source:operate` before notifying Proxy with `{ agentId, revisionId }` as `recipient`. Principal denials request restored access and name only selected or readable Sources.

OCC sends Proxy each authorized Source reference, `recipient`, and TokenService-bound resolver. Box Proxy scopes delivery to that revision; OCC-custody OpenShell still checks all Sandboxes sharing the Provider; native OpenShell checks the authoritative Provider read-only. OCC reports `succeeded`, `resolution_failed`, or `delivery_failed` per Source (see [verification scope](../reference/credential-sources.md#implementation-status)).

#### Retire the Source

Agent, revision, deployment, provisioning or Plugin slot references block deletion (`409`).
OCC records OAuth revocation intent and calls the recorded Proxy’s `retireSource`.
OpenShell removes OCC delivery copies. Strands Box verifies their absence after teardown.
Failure preserves custody (`503`). Worker retries pending OAuth retirement.
[OpenShell custody](token-service-static-custody.md#4-retire-the-source) has no copy.
TokenService deletes the Provider and profile.

### 7. Enroll a Codex PAT Source

`packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`, `packages/occ/src/plugin-discovery.ts:withPluginDiscoveryCredential`, `apps/controller/src/drivers/plugin/hosted-catalog.ts`

After [standard Source enrollment](../guides/deploy/credential-lifecycle.md#enroll-a-codex-pat-source), Hosted Apps resolves the static `codex-pat`, Plugin Driver verifies the account and admission records Proxy delivery.

## Debugging and Verification

PostgreSQL tests use controlled transports:

- [OpenShell](../../tests/integration/postgres-staged-agent-credential-binding.test.ts): withdrawal delays activation until claim release and detach. Maintenance preserves the model route.
- [Box](../../tests/integration/postgres-staged-strands-github-admission.test.ts): repository downgrades, refusal audits, authority loss before both POSTs and after sending material, and rollback before either write.
- [Worker](../../tests/integration/postgres-worker-agent-revision-credential-sources.test.ts): PATCH, retry authorization and Proxy receipts. See [custody verification](token-service-static-custody.md#debugging-and-verification).

Retry audit and `credential.resolution_failed` or `credential.delivery_failed` logs identify Namespace, Source, request and error code without credentials or backend errors.

## Related docs

- [Credential sources](../reference/credential-sources.md)
- [Managed static Sources](../reference/credential-sources/managed-static.md)
- [Credential custody](token-service-static-custody.md)

[Refresh flow history](https://github.com/openclaw/openclaw-enterprise/blob/2ed738ba4cb4c54802879a4c41ca98221f9716e8/docs/flows/credential-source-refresh.md) records the retired implementation.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-19 01:25: Trace the signing Client’s approval for direct, Plugin and model requests. (authoring-run/c3d1cf4f-36a7-42ff-8489-d9f93bdd4c0f - 2978bb78e044bee039c0245f3c77196169ac428d)
- 2026-12-19 01:10: Trace JWT Bearer enrollment and renewal. (authoring-run/1a06d5ad-b3d8-4d09-947a-f85c72c401c8 - 76083256688e852bcd9614bce41937b81fa4b0eb)
- 2026-12-19 01:10: Describe signing key verification. (authoring-run/9b5bc6e9-7d69-4fc1-a195-5e526bf415c8 - 44ff54c46712b3cc24c8433443273515e0aa49f0)
- 2026-12-18 23:55: Trace enrollment and refresh status. (authoring-run/8d033e16-0d95-4034-ab57-aea6b5316e60 - 43a072be13bf2ed74fe1d1570324d43d26083000)
- 2026-12-18 23:26: Trace Google API and Plugin credentials. (authoring-run/f8ccd666-2056-46cb-aa2c-6f9b7f68eaed - 210a6aace3a652e305bf7525f329b547b9c99521)
- 2026-12-18 21:31: Trace JWT exchange and renewal. (authoring-run/2768f8c9-f725-4023-b5e5-9bd69e05655b - 900bf34bbff5d8f6fd5f5a8dd29dd2b87d53baa5)
- 2026-12-18 08:33: Verify federation sources. (authoring-run/aea973f7-794e-4315-aff9-10578d0cf8e1 - 0992d077f30e9b8707a0cf7025d55e5c4ee4a34d)
- 2026-12-18 07:21: Check the selected Source's own Template. (authoring-run/7e913446-3610-477f-aff5-98deffc6bc52 - 6a093985fca32cfebd22da37421e32d89dfde66d)
- 2026-12-18 02:19: Trace API workload impersonation and renewal. (authoring-run/0b0de614-2088-433a-8731-0a7050f7d94d - 51700596c318f4ecd76ff0578a4e30d0a95a909a)
- 2026-12-18 02:12: Consolidate Template checks at admission. (authoring-run/a802a331-c31b-4b98-9497-096865ff9f2e - 667ecd6141a776f297e9cd083e2a487f124cb0ce)
- 2026-12-17 22:28: Trace inference approval against original consent and current settings. (authoring-run/25cfba32-f5c4-4473-90c2-6b331e3bdb26 - 0086c25c9a736f3f147373cc498689c2171b68d3)
- 2026-12-16 19:34: Reconcile network and readiness checks. (authoring-run/4dbd5140-d5a7-4f61-abcf-f5ce2bd15be8 - 7a2f6cf2699b63cceb6c66d8faae8c2b0db2ab01)
- 2026-12-16 17:21: Connect binding and readiness checks. (authoring-run/40fc1ff0-4b4b-434e-9aca-4d446c7b3df2 - dc1e4d2e2793db2afbc7f7fe48f6239a307d0a98)
- 2026-12-16 00:21: Trace active binding IDs and revision-owned rules. (authoring-run/90742a0c-83ff-45c0-bf50-0488906ae75c - 3115e35ba8476b7b49a147e0fe13b4b6a1fe61d9)
- 2026-12-15 22:55: Trace native binding checks and Provider renewal on OpenShell and Box. (authoring-run/a075746a-72dd-488f-a764-4deb0b43e237 - 8e06d5ad9120e99ed47ac5a87894e5182d0ea842)
- 2026-12-15 20:25: Check process identity after restart. (authoring-run/6d14ded9-6ef3-45a0-ba32-f0b035244914 - 25e92e48ef01515aec3c25b14bf340588dcead00)
- 2026-12-15 02:36: Wait for supervisor acceptance. (authoring-run/7ed96e52-fc46-47da-b48a-326592a58dc8 - 176ab04b73d1adf50e61a2fdf5706e535adbc27f)
- 2026-12-15 01:42: Trace OpenShell readiness checks. (authoring-run/ca6cf29d-ed26-4fd3-85a8-c46dfe9bcb43 - debd12fd4fc7cbf69093ad190f25891a519332b5)
- 2026-12-15 01:03: Trace refusal on both bundled Proxies. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - 1f91cb88bb9121a7616874b1a003a5dbb52f5d95)
- 2026-12-15 00:32: Trace shared model and direct API port restrictions. (authoring-run/01007061-1c6e-4780-b7ed-4c78d4a24601 - a31e11ea27c13d91d92e28043505f3c382ba7406)
- 2026-12-14 19:21: Trace approved private model endpoints and custom HTTPS ports. (authoring-run/1ba6fa99-d76f-45db-8543-9e0a8528c486 - d69248628955b21d76813fc6e3b0518893e21787)
- 2026-12-11 08:38: Trace OpenShell dispatch. (authoring-run/b8126e90-1d02-4b74-9652-f45543e891b5 - 00dd0c1d7bcbdeb9ac7f173287b3462e959004e6)
- 2026-12-11 01:38: Trace model admission within one transaction. (authoring-run/ec034774-297a-408d-afc7-f574ad81d74a - 3db1e6e04ed8b4e1f3d4792da295e3f191b3504e)
- 2026-12-08 22:12: Clarify GitHub retries. (authoring-run/248fd787-c236-4147-90d8-397997d42196 - 3d1b695c3fbc324bbc21f4e84a98520b95a397c3)
- 2026-12-08 07:21: Trace protected startup copies and independent delivery retries. (authoring-run/c68d22f9-b64d-4dbc-bf14-56511feb3960 - 37e6be8bc12ee7a0f2747a643ba5dfb2253ac401)
- 2026-12-08 05:15: Describe Strands authorization through revision bindings and Source grants. (authoring-run/7c41b075-839d-4f48-8b61-d4bb9e215b45 - fcad26d3c3b7f723565845a203616044ead8512a)
- 2026-12-08 04:24: Explain how Stop settles late startup withdrawals. (authoring-run/96764c99-2ec2-4f54-8ae4-27f5782de876 - 80b33037203f4c3908b49875c3f522ca7fda1afb)
- 2026-12-07 22:26: Include hosted requests on Codex OAuth bindings. (authoring-run/0f74a4a6-67ed-434b-b8cd-e8fefa9cebea - 5ce686733db72428e47ebf5463d77c98e08c14d5)
- 2026-12-06 00:42: Link the Box checks to their PostgreSQL suite. (authoring-run/224db829-f9b8-4d7d-b806-2d825d094acc - c97d2b6de3e8c320b21b124fa3fe3cfd4af6b33a)
- 2026-12-04 23:33: Reconcile staged Box dispatch with pending withdrawal and serialized Worker claims. (authoring-run/d9fe46a7-38c7-43a7-8649-527a7740d868 - 242fc27b89d9f87b629bee77b8f5916ed0371dcc)

[Earlier changes](credential-source-lifecycle/history.md).
