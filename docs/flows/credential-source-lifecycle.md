---
created: "2026-09-26"
updated: 2026-12-06
last_updated_session: authoring-run/528edd82-f0a7-4ce8-b179-af9689a264c4
---

# Credential source lifecycle flow

## Overview

OpenClaw Control Plane (OCC) saves [authorized Source policies](../reference/credential-sources.md#intended-credential-flow) in Agent revisions. Compute, Worker, Sandbox and Credential Proxy prepare delivery before Harness startup; see [current limits](../reference/credential-sources.md#implementation-status).

## Entry Points

- Trigger: register, bind, deploy, withdraw, update, retry delivery for, or retire a managed credential Source.
- Source: `packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`
- Source: `packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`
- Source: `packages/occ/src/agent-credential-retry.ts:pushAgentCredentials`
- Context: a ready Namespace, selected TokenService, Sandbox and Credential Proxy, and the caller's and Agent's required Source permissions.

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

OCC checks `credential_source:create`, validates any Static Template, grants access, audits creation and returns nonsecret metadata. TokenService [stores the credential](token-service-static-custody.md).

Installation startup rejects retired `credential_gateway` and `credential_refresh`
Backend members (`packages/occ/src/backends.ts:validateOpenShellBackend`).

[Production startup](production-startup.md) accepts OpenShell TokenService. The
Driver checks the [credential size limit](../reference/credential-sources/openshell.md#static-sources)
before importing profiles or changing Providers.

Public metadata uses a separate Sandbox rule. The [protected metadata Source](../reference/credential-sources/protected-repository-metadata.md) is retired.

For confidential OAuth and GitHub Apps, [OpenShell](../../apps/controller/src/drivers/token-service/openshell/workspace-secret.ts)
checks Workspace and Secret IDs. OCC locks the Client through publication and
records the Secret ID. Worker removes orphans without reading values. Possible
late writes retain reservations until cleanup or confirmed Workspace removal.

For [Template consent](connection-templates.md), `packages/occ/src/oauth-consent.ts:matchesConnection`
checks scope, method, issuer and token URL. Both Drivers accept Installation
or Namespace public Clients. [Source metadata](../reference/credential-sources.md#read-and-list-sources)
pins the Client and Template version.
[Reconnect](../reference/connection-templates.md#reconnect-an-incompatible-grant) if unconfigured.

Both Drivers [record](../../apps/controller/src/drivers/token-service/source-metadata.ts)
account, consent and scopes. [OpenShell enrollment](../../apps/controller/src/drivers/token-service/openshell/driver.ts)
commits Provider identity, then [rechecks](../../apps/controller/src/drivers/token-service/openshell/provider.ts)
Workspace, Provider and Client before enabling [Gateway renewal](../reference/credential-sources/openshell.md#oauth-accounts)
with the saved URL and MCP resource.

`packages/occ/src/oauth-consent.ts:publishOAuthSource` rechecks session and authority,
then atomically records consent, grants creator access and publishes `ready`.
Browser consent grants exact Source access. Device login uses its configured role.
Failed registrations remain unusable but removable.

#### Device authorization and configuration

`packages/occ/src/device-authorization-flow.ts:createDeviceAuthorizationFlow`

OCC binds login to actor, Namespace, optional Agent and TokenService, then claims the PostgreSQL session before polling. After exchange, OCC checks Agent and Source permissions, session version, expiry and TokenService ownership before storage. Expired logins cannot publish; closing a completed session keeps the Source available.

GitHub App Sources follow the [issuance and renewal flow](#issue-and-renew-a-github-installation-token).

<a id="3-bind-and-admit-an-agent-revision"></a>

### 2. Bind and admit an Agent revision

`packages/occ/src/harness-auth.ts:authorizeHarnessAuthSource`, `packages/occ/src/agent-credential-access.ts:authorizeAgentCredentialSources`, `packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`, `apps/controller/src/composition/model-credential-presets.ts:resolveModelCredentialPreset`

OCC checks Source readiness, owner, Namespace and caller and Agent permissions.

`harnessAuth.sourceId` selects the model Source. Protocol and base URL determine the inference POST. [Custom OpenShell endpoints](../reference/credential-sources/managed-static.md#custom-openai-compatible-endpoints) require a Static Template and DNS host. Dedicated Codex supports Responses on approved HTTPS ports. Dedicated OpenClaw supports Responses or Chat Completions on 443. Plaintext requests can still receive keys.

[Direct bindings](../reference/credential-sources.md#bind-a-source-to-an-agent) require a Sandbox, distinct Sources and explicit Template methods for DNS hosts on 443. Use Static Templates or manual OAuth with matching consent. OCC rejects reserved or duplicate environment names, Secret or normalized Configuration collisions, and requests matching public Plugin or repository routes.

`admitCredentialPolicy` separates [credential headers](../reference/drivers/credential-proxy.md#properties) from network grants. [Guided provisioning](agent-provisioning.md) immediately checks model policy support. Deployment builds policy first. OCC checks the selected Sandbox and Credential Proxy with the draft’s optional Compute Gateway endpoint before saving the revision or queuing work.

- [OpenShell](../../apps/controller/src/composition/openshell-credential-admission.ts) reserves the Workspace host and port for node enrollment. OCC rejects matching direct routes regardless of path (`409`, naming the environment variable). Every Sandbox process can use model and direct routes without Agent network rules or ceiling entries. [HTTP rules](../reference/sandbox-policies.md#authority-and-admission) replace matching exact-host grants. Admission rejects covering wildcards and conflicting `HEAD` grants. Proxy verifies direct and Plugin `GET`-only routes deny `HEAD`, including subtree bases. Public Plugin discovery carries no binding.
- [Strands Box](strands-box-companion.md#managed-source-startup) pairs a dedicated Codex Agent with its static OpenAI preset Source through `agentGrants`. The only model route is `POST api.openai.com:443/v1/responses`. The [Box qualifier](../../apps/controller/src/composition/strands-box-credential-admission.ts) admits direct routes on configured port-443 endpoints. It rejects prefixes overlapping another binding or public route. Network and injection policies both use `subject: "agent"`.

OCC rechecks model, Plugin and direct Template versions, then selected Drivers. [PostgreSQL State](../../packages/occ/src/state/postgres-state.ts) locks versions through commit (`409` on mismatch). Redeploy to change versions or approved requests.

<a id="4-resolve-the-source-at-dispatch"></a>
<a id="pending-native-integration"></a>

### 3. Prepare credential delivery

`apps/controller/src/drivers/compute/kubernetes/index.ts:prepareRevisionWorkloads`, `apps/controller/src/worker.ts:configureCredentialDeployment`, `apps/controller/src/worker.ts:withStagedHandoffFence`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:configureDeployment`

Compute opens authenticated operator enrollment on an idle Sandbox without model routes. `authorizedCredentialDeployment` matches each Source’s identity, type and TokenService to the revision. It checks caller and Agent access and saved `repositoryAccess` in configured and live modes (`repositoryAccessAuthorizesStagedRevision`). It refuses pending withdrawals or unavailable Sources and records authorized IDs in `preparedSourceIds`.

The [Worker](controller-worker.md#5-invoke-compute-while-renewing-the-live-claim) locks IAM, Namespace, Agent and claim, checks revision, repository authority, withdrawals and permissions, then calls `proxy.configureDeployment`. It unlocks before awaiting the result. Resolvers recheck before cached delivery or reads and after fresh reads. `finalizeRevision` audits IAM refusals as `authorization_denial`.

With OCC custody, Worker resolves each Source once per preparation. OpenShell Proxy checks each version before attachment; mismatches delay activation until fresh delivery. Static updates refresh copies; each binding gets a fresh placeholder.

For [OpenShell custody](../reference/credential-sources/openshell.md), `apps/controller/src/drivers/token-service/openshell/driver.ts:resolveNativeProvider` verifies Source, Workspace and Provider identity before Proxy attaches it. `apps/controller/src/drivers/sandbox/openshell/driver.ts:prepareStagedHarness` maps its supervisor placeholder to the binding's environment and removes the internal variable before Harness startup. Dedicated OpenClaw stores placeholders in `directCredentialPlaceholders`; `deploy/runtime/openshell-direct-credentials.cjs` sets them per tool command.

Worker authenticates the Box launcher and verifies access and projections before release. Box reads direct tokens from `credsd://api_<N>`, keeping them out of the launcher environment. Static tokens stay fixed in `-material` without `expires_at`; Box reloads OAuth from `-refresh`. Each mounted file (`material.json` or `tokens.json`) must fit within 64 KiB.

For every Sandbox process, admission freezes [three OAuth requests](../reference/credential-sources.md#codex-account-model-requests) or [seven base PAT requests](../reference/credential-sources/managed-static.md#codex-pat). [Enabled hosted plugins](agent-plugins.md#2-admit-an-immutable-plugin-deployment) add exact requests for managed PATs. Both use placeholders. Worker projects trusted OAuth account metadata.

Sandbox rejects overlapping public routes and unsupported broad Plugin grants. [Managed MCP](../reference/drivers/credential-proxy.md) limits RPCs and tools to the approved endpoint. For Git, Proxy checks full policy, allowing name-only rules for approved attached Providers. OpenShell derives each policy request ID from Agent revision and Sandbox resource version. Compute waits for Sandbox policy and Proxy readiness.

### 4. Activate and stop the Agent

`apps/controller/src/worker.ts:authorizedCredentialDeployment`, `apps/controller/src/worker.ts:stagedRevision`, `apps/controller/src/drivers/compute/kubernetes/index.ts:activateRevision`

Worker combines `preparedSourceIds` from preparation and activation, then rechecks authority and active revision at handoff. For initial Box material and release, it rechecks after SDK authentication, immediately before POST. A [release already sent](strands-box-companion.md#managed-source-startup) can reach the launcher after Stop.

OpenShell OAuth requires eligible custody and a Provider-version readiness receipt. Sandbox starts the Harness. Compute publishes chat and delegated browser routes after authenticated readiness and workspace-node enrollment. Pending readiness delays activation. Terminal errors fail it.

On Stop, Compute deletes the Sandbox and retains the saved target until Proxy confirms removal or absence. If cleanup keeps the Sandbox, Sandbox Driver removes the policy Provider reference before Proxy detaches it and retires its delivery copy and profile after the last detach. OpenShell custody retains the authoritative Provider until Source DELETE.

### 5. Withdraw an Agent binding

`packages/occ/src/agent-credential-withdrawal.ts:withdrawAgentCredentialSource`, `apps/controller/src/worker.ts:processCredentialWithdrawal`, `apps/controller/src/drivers/compute/kubernetes/index.ts:withdrawCredentialSource`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:removeDeployment`

OCC checks `agent:operate`, records pending withdrawal and queues work. Reconciliation can see the request while holding the Agent claim. After release, the withdrawal Worker can claim the Agent and recheck the requester.

On OpenShell, [withdrawal](../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts) preserves independent grants and rejects overlaps. Only withdrawal accepts an older literal Plugin read without its `HEAD` denial; if kept, Sandbox adds the denial. Proxy detaches the binding from its recorded target and confirms a `REVOKED` receipt or Sandbox absence; unconfirmed removal stays pending (`DEPENDENCY_UNAVAILABLE`).

Box model withdrawal blocks new OCC HTTP chats. Direct or GitHub withdrawal leaves the model eligible. Any withdrawal blocks refresh for every Source on that revision. Cached material remains usable until Stop confirms Pod and copy removal.

A [Gateway startup binding](../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent) to the same static Source requires runtime retirement even after Proxy detach.

Worker omits optional Plugin, repository and direct bindings confirmed `revoked` before preparation. Maintenance of remaining non-repository routes can continue unless the repository is `retiring`. A pending or confirmed withdrawal for a Source in `preparedSourceIds` blocks the next Worker handoff (`DependencyUnavailableError`). Refusal does not confirm removal. Missing required models or failed readiness also block activation. OpenShell Proxy waits until loaded policy and Provider fingerprint agree.

With OCC custody, OpenShell Proxy retires copies and profiles after the last detach; with OpenShell custody, the authoritative Provider and profile remain in the Workspace. TokenService retains the Source credential; already-sent requests can complete. See the [same-name detach limit](../reference/credential-sources.md#implementation-status).

<a id="2-update-a-source"></a>
<a id="5-retire-a-source"></a>

### 6. Update or retire a Source

`packages/occ/src/managed-credential-sources.ts:updateManagedCredentialSource`, `packages/occ/src/managed-credential-sources.ts:deleteCredentialSource`

OCC checks exact Source permission and dispatches static replacement to TokenService. OpenShell can replace keys during use; Box returns `409` for active or retained revisions. Changing or removing the provider preset requires an unbound Source and separate request.

#### Deliver Source updates

`apps/controller/src/composition/token-service.ts:installTokenServiceDriver`, `apps/controller/src/drivers/token-service/occ/driver.ts:updateSource`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:notifyCredentialUpdated`

Before each push, TokenService authorizes recipient Agent `operate`. Static and OAuth pushes check only the pushed Source (a lost grant elsewhere is that Source's withdrawal); GitHub App pushes check every active binding. Denials refuse delivery (`iam_authorization_denied`).

With OCC custody, OpenShell Proxy uses trusted Namespace placement, checks each Provider’s recipients and resource version before resolving the Source, and rechecks recipients before writing against that version (withdrawal can still race with the write). For matching Source versions, Proxy re-lists recipients after resolution and checks authorization and serving receipts without rewriting; versionless repairs rewrite copies until the version changes. Earlier writes stand.

For rotating OAuth and GitHub tokens, [Box Proxy](../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts) reads the refresh Secret before resolving the token, rechecking authority and re-reading both on conflict.

With OpenShell custody, TokenService updates the authoritative Workspace Provider, Proxy checks its new resource version, and OpenShell updates attached Sandboxes.

Delivery failure leaves committed material in custody: PATCH audits update and failure separately and returns `503 DEPENDENCY_UNAVAILABLE`; OAuth keeps the old schedule due and retries the committed version without re-exchanging the grant.

<a id="6-issue-and-renew-a-github-installation-token"></a>

#### Issue and renew a GitHub installation token

[Register the Client](../../packages/occ/src/credential-client-administration.ts) for selected GitHub accounts or the installation in the configured registry; the Source references it for renewal and Agents never receive its key.

[Admission](agent-repository-credentials.md) resolves installation, repositories and permissions. Reuse requires the same Namespace, TokenService, Client and scope; one permission map covers the token and Sandboxes enforce routes.

Before issuance, [OCC checks scope](../../apps/controller/src/connections/github-app-enrollment.ts) against current grants, locks the Client before publication, and compares the reviewed policy version under lock for Console grants (removing and restoring a grant requires a new request).

- [OCC](../../apps/controller/src/drivers/token-service/occ/driver.ts) releases the DB connection before contacting GitHub; the [issuer](../../apps/controller/src/connections/github-app-issuer.ts) mints by ID or verifies installation owner before minting by name. OCC checks IDs, permissions, expiry and repository limits, attempts revocation after known refusal, and requires registration verification before retrying uncertain commits.
- [OpenShell](../../apps/controller/src/drivers/token-service/openshell/github-app.ts) records Provider ownership, Workspace Secret reference, repository IDs and permissions; OCC rechecks the version before enabling independent Gateway renewal. [Deployment](../../apps/controller/src/drivers/token-service/openshell/provider.ts) waits on temporary failures, returns `GITHUB_APP_CONFIGURATION_REQUIRED` for configuration or reauthorization failures, and permits withdrawal.

OCC scans every five seconds. Box starts renewal at half usable lifetime (45–120 seconds); older receipts and other paths use 45 seconds. Locked renewal rechecks grants and limits and mints by verified ID. A new token needs 60 usable seconds; shorter-lived or insufficient tokens defer renewal to 45 seconds, preserving usable scoped tokens. Delivery may miss expiry. Pending retries alternate with due minting; [Box delivery](../../apps/controller/src/composition/token-service.ts) stays pending for excluded routes. Proxy checks recipients.

TokenService saves a shorter deadline for the same token even on cancellation, closes local access before revoking expired or rejected tokens, and Proxy sends an inert replacement. On receipt the Pod daemon retires the old version and refuses Git and API lookups at expiry; Box may use its cache until refresh or provider refusal.

A rejected grant blocks replacement (including manual rotation) until confirmed revocation or provider expiry plus skew, while other Sources continue. Upgrade verifiers first, drain old writers before enabling new ones, and settle rejected grants before rollback (older code can drop retry state or reject expired projections). Shutdown drains GitHub and [OAuth](connection-templates.md#5-renew-the-grant) scans before closing PostgreSQL.

OCC retries retirement after deployment-created Git Sources lose their last blocking reference, preserving manual Sources and shared Clients. Removing a Provider stops renewal; issued tokens may remain valid until expiry.

#### Retry delivery

`apps/controller/src/http/credential-sources.ts:pushAgentCredentials`, `packages/occ/src/agent-credential-retry.ts:pushAgentCredentials`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:notifyCredentialUpdated`

OCC selects unwithdrawn bindings from the active revision and checks caller `agent:operate`, exact `credential_source:update`, and Agent `credential_source:operate` for the whole request before notifying Proxy. Principal denials request restored access and name only selected or readable Sources.

OCC sends Proxy each authorized Source reference and TokenService-bound resolver. For OCC custody, Proxy retries the conditional update (which can affect other Agents sharing that Provider) and verifies serving receipts, including stale targets at the same version. With OpenShell custody, Proxy checks Provider and renewal status; verify delivery in the running Sandbox. OCC reports `succeeded`, `resolution_failed`, or `delivery_failed` per Source (see [verification scope](../reference/credential-sources.md#implementation-status)).

#### Retire the Source

OCC returns `409` while Agent, revision, deployment, provisioning or Plugin slot references remain. When cleared, OCC records any OAuth revocation intent. For OCC custody, Proxy retires delivery copies before TokenService removes custody (Proxy failure returns `503` and retains custody); Worker retries pending OAuth retirement. For OpenShell custody, TokenService deletes the authoritative Provider and profile (see [static custody](token-service-static-custody.md#4-retire-the-source)).

### 7. Enroll a Codex PAT Source

`packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`, `packages/occ/src/plugin-discovery.ts:withPluginDiscoveryCredential`, `apps/controller/src/drivers/plugin/hosted-catalog.ts`

Under ordinary Source creation grants, a caller enrolls a static `codex-pat` preset Source in TokenService custody. Hosted Apps resolves it, Plugin Driver verifies the account, and Agent admission records it for Proxy delivery. See [Enroll a Codex PAT Source](../guides/deploy/credential-lifecycle.md#enroll-a-codex-pat-source).

## Debugging and Verification

[OpenShell](../../tests/integration/postgres-staged-agent-credential-binding.test.ts) tests Fastify withdrawal during reconciliation. Activation waits, the withdrawal Worker detaches the Provider after claim release, and later maintenance keeps the model route. [Box](../../tests/integration/postgres-staged-strands-github-admission.test.ts) tests repository downgrades, refusal audits, authority loss before both POSTs and after material send, and rollback before either write. These PostgreSQL fixtures use controlled transports. Stop cannot recall a release already sent. [Worker tests](../../tests/integration/postgres-worker-agent-revision-credential-sources.test.ts) cover PATCH, retry authorization and Proxy receipts. See [custody verification](token-service-static-custody.md#debugging-and-verification).

Retry audit and `credential.resolution_failed` or `credential.delivery_failed` logs identify Namespace, Source, request and error code without credentials or backend errors.

## Related docs

- [Credential sources](../reference/credential-sources.md)
- [Managed static Sources](../reference/credential-sources/managed-static.md)
- [Credential custody](token-service-static-custody.md)

[Refresh flow history](https://github.com/openclaw/openclaw-enterprise/blob/2ed738ba4cb4c54802879a4c41ca98221f9716e8/docs/flows/credential-source-refresh.md) records the retired implementation.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-06 02:00: Trace qualification and Workspace refusals. (authoring-run/528edd82-f0a7-4ce8-b179-af9689a264c4 - b1f4ff78a964f3164aabdead3a2ab81073602c92)
- 2026-12-06 00:42: Link the Box checks to their PostgreSQL suite. (authoring-run/224db829-f9b8-4d7d-b806-2d825d094acc - c97d2b6de3e8c320b21b124fa3fe3cfd4af6b33a)
- 2026-12-04 23:33: Reconcile staged Box dispatch with pending withdrawal and serialized Worker claims. (authoring-run/d9fe46a7-38c7-43a7-8649-527a7740d868 - 242fc27b89d9f87b629bee77b8f5916ed0371dcc)
- 2026-12-04 21:32: Document staged Box dispatch and the Stop limitation. (authoring-run/8e8cc703-1bba-4379-b538-c7aa1153dbfb - 30f9db8f151eb15bcab682c414e7dcd707abb132)
- 2026-12-04 15:19: Trace pending withdrawal and the next Worker claim. (authoring-run/0a1be1d4-9e34-4192-9362-6af9bc1618da - da176bf05ba63d9675c515d9a0de0456d30587d4)
- 2026-12-04 15:15: Reconcile the staged handoff checks with current OpenShell enrollment and model access. (authoring-run/0a1be1d4-9e34-4192-9362-6af9bc1618da - 30f9db8f151eb15bcab682c414e7dcd707abb132)

Earlier entries are preserved in [credential source lifecycle documentation history](credential-source-lifecycle/history.md).
