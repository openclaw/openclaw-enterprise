---
created: "2026-09-26"
updated: 2026-12-04
last_updated_session: authoring-run/376f888b-5beb-4300-99ab-3b69ed78914d
---

# Credential source lifecycle flow

## Overview

OpenClaw Control Plane (OCC) saves [authorized Source policies](../reference/credential-sources.md#intended-credential-flow) in Agent revisions. Compute, Worker, Sandbox and Credential Proxy prepare delivery before Harness startup; see [current limits](../reference/credential-sources.md#implementation-status).

## Entry Points

- Trigger: register, bind, deploy, withdraw, update, retry delivery for, or retire a managed credential Source.
- Source: `packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`
- Source: `packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`
- Source: `packages/occ/src/agent-credential-retry.ts:pushAgentCredentials`
- Context: a ready Namespace, selected CredentialService, Sandbox and Credential Proxy, and the caller's and Agent's required Source permissions.

## Flow

```mermaid
graph TD
  Select["<b>OCC</b><br/>Authorize and validate Template"] --> Register["<b>CredentialService</b><br/>Store Source"]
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
  Traffic -->|rotation allowed| Update["<b>CredentialService</b><br/>Commit replacement"]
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

OCC checks `credential_source:create`, validates any Static Template, grants access, audits creation and returns nonsecret metadata. CredentialService [stores the credential](credential-service-static-custody.md).

Installation startup rejects retired `credential_gateway` and `credential_refresh`
Backend members (`packages/occ/src/backends.ts:validateOpenShellBackend`).

[Production startup](production-startup.md) accepts OpenShell CredentialService. The
Driver checks the [credential size limit](../reference/credential-sources/openshell.md#static-sources)
before importing profiles or changing Providers.

Public metadata uses a separate Sandbox rule. The [protected metadata Source](../reference/credential-sources/protected-repository-metadata.md) is retired.

For confidential OAuth or GitHub App Clients in OpenShell custody, [`OpenShellClientSecrets.prepare`](../../apps/controller/src/drivers/credential-service/openshell/workspace-secret.ts) identifies the Workspace. OCC locks the Client through publication and records the Secret ID. The Driver checks both IDs before use. Worker removes matching orphans without reading values; possible late writes retain reservations until cleanup or confirmed Workspace removal.

For Template consent, OCC checks the selected owner’s renewal support before
offering a Client. OpenShell uses
`apps/controller/src/drivers/credential-service/openshell/refresh.ts:supportsOpenShellRenewal`.
[Source metadata](../reference/credential-sources.md#read-and-list-sources)
retains the original Template version and Client.
[Reconnect](../reference/connection-templates.md#reconnect-an-incompatible-grant) if that version lacks configuration.

Both Drivers use [`buildOAuthSource`](../../apps/controller/src/drivers/credential-service/source-metadata.ts)
to record the account, consent and scopes.
In [`OpenShellCredentialServiceDriver.enrollOAuth`](../../apps/controller/src/drivers/credential-service/openshell/driver.ts),
the Driver commits the Provider identity on a registering Source. In a second
transaction, the Driver and [Provider store](../../apps/controller/src/drivers/credential-service/openshell/provider.ts)
check the same Workspace, Provider and Client before enabling renewal. The
Gateway can then refresh independently. The [Driver guide](../../apps/controller/src/drivers/credential-service/openshell/README.md)
explains how the files divide this work.

A CredentialService Driver can return a `registering` OAuth Source. In `packages/occ/src/oauth-consent.ts:publishOAuthSource`, OCC rechecks the caller’s session and permissions, then atomically records consent, applies any creator binding and publishes `ready`. Browser consent grants the owner exact Source access; device login uses any configured creator role. If publication fails, Agents cannot use the Source. An administrator can retire it.

#### Device authorization and configuration

`packages/occ/src/device-authorization-flow.ts:createDeviceAuthorizationFlow`

OCC binds login to the actor, Namespace, optional Agent and CredentialService, then claims the PostgreSQL session before polling. After exchange, OCC checks Agent and Source permissions, session version, expiry and CredentialService ownership before storage. Expired logins cannot publish; closing a completed session leaves the Source available.

GitHub App Sources follow the [issuance and renewal flow](#issue-and-renew-a-github-installation-token).

<a id="3-bind-and-admit-an-agent-revision"></a>

### 2. Bind and admit an Agent revision

`packages/occ/src/harness-auth.ts:authorizeHarnessAuthSource`, `packages/occ/src/agent-credential-access.ts:authorizeAgentCredentialSources`, `packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`, `apps/controller/src/composition/model-credential-presets.ts:resolveModelCredentialPreset`

OCC checks Source readiness, owner, Namespace, and caller and Agent permissions.

OCC selects the model Source by `harnessAuth.sourceId`, regardless of binding order. For [custom model endpoints](../reference/credential-sources/managed-static.md#custom-openai-compatible-endpoints), OpenShell requires a Static Template and a DNS host. Dedicated Codex supports Responses on an approved HTTPS port. Dedicated OpenClaw supports Responses or Chat Completions on port 443. OCC derives the exact inference POST from the selected protocol and base URL. Saved grants and derived requests must fit the Installation ceiling. A matching plaintext request can still receive the key on OpenShell.

[Direct bindings](../reference/credential-sources.md#bind-a-source-to-an-agent) require a different Source, a Sandbox and a Static Template or configured manual OAuth Template with explicit methods and DNS hosts on port 443. Each direct binding names its Source and environment variable. OCC rejects reserved or duplicate `credentialSources[].environment` names, collisions with Secret bindings or normalized Configuration variables, and direct requests matching public Plugin or repository requests. OAuth also requires active matching consent.

OCC saves each request’s [credential header](../reference/drivers/credential-proxy.md#properties) separately from network grants.

- [OpenShell](../../apps/controller/src/composition/openshell-credential-admission.ts) lets every Sandbox process use direct routes (`binary: "/**"`) without a saved Agent network rule. HTTP rules replace port 443 on exact hosts and keep approved model requests. Admission rejects covering wildcards and conflicting `HEAD` grants on new revisions. The compiler denies `HEAD` on direct and Plugin `GET`-only credential routes, including subtree bases. Credential Proxy verifies the denials. Public Plugin discovery carries no binding.
- [Strands Box](strands-box-companion.md#managed-source-startup) pairs a dedicated Codex Agent with its static OpenAI preset Source through `agentGrants`. The only model route is `POST api.openai.com:443/v1/responses`. The [Box qualifier](../../apps/controller/src/composition/strands-box-credential-admission.ts) admits direct routes on configured port-443 endpoints. It rejects prefixes overlapping another binding or public route. Network and injection policies both use `subject: "agent"`.

OCC rechecks model, Plugin and direct Template versions together, then the selected Drivers. [PostgreSQL State](../../packages/occ/src/state/postgres-state.ts) locks each Template version through commit. Version mismatches return `409`. The revision stores the versions and approved requests. Changing those requests requires a new deployment.

<a id="4-resolve-the-source-at-dispatch"></a>
<a id="pending-native-integration"></a>

### 3. Prepare credential delivery

`apps/controller/src/drivers/compute/kubernetes/index.ts:prepareRevisionWorkloads`, `apps/controller/src/worker.ts:configureCredentialDeployment`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:configureDeployment`

Compute opens authenticated operator enrollment on an idle Sandbox without model routes. Worker rechecks caller and Agent access, matches Source identity, type and CredentialService to the revision, and refuses withdrawn or unavailable Sources. Proxy resolves only admitted Sources.

With OCC custody, Worker resolves each Source once per preparation. OpenShell Proxy independently checks each version before attachment; mismatches delay activation until fresh delivery. Static updates can refresh copies. Each binding gets a fresh placeholder.

For [OpenShell custody](../reference/credential-sources/openshell.md), `apps/controller/src/drivers/credential-service/openshell/driver.ts:resolveNativeProvider` verifies Source, Workspace, and Provider identity. Proxy attaches that Provider. `apps/controller/src/drivers/sandbox/openshell/driver.ts:prepareStagedHarness` maps its Source-specific supervisor placeholder to the binding's environment and removes the internal variable before starting the Harness. Dedicated OpenClaw records verified placeholders in worker tool data (`directCredentialPlaceholders`); `deploy/runtime/openshell-direct-credentials.cjs` sets them for one tool command.

Worker authenticates the Box launcher and verifies access and projections before release. Box reads direct tokens from `credsd://api_<N>`, keeping them out of the launcher environment. Static tokens stay fixed in `-material` without `expires_at`. Box reloads OAuth from `-refresh`. Each complete mounted file (`material.json` or `tokens.json`) must fit within 64 KiB.

For one stock executable, admission freezes [three OAuth requests](../reference/credential-sources.md#codex-account-model-requests) or [seven base PAT requests](../reference/credential-sources/managed-static.md#codex-pat) within the Installation ceiling. [Enabled hosted plugins](agent-plugins.md#2-admit-an-immutable-plugin-deployment) add exact requests for managed PATs. Both use placeholders. Worker projects trusted OAuth account metadata.

Sandbox rejects overlapping public routes and unsupported broad Plugin grants. [Managed MCP](../reference/drivers/credential-proxy.md) limits RPCs and tools to the approved endpoint. For Git, Proxy checks the full policy, allowing name-only rules for approved attached Providers. OpenShell derives each policy request ID from the Agent revision and Sandbox resource version. Compute waits for Sandbox policy and Proxy readiness.

### 4. Activate and stop the Agent

`apps/controller/src/worker.ts:authorizedCredentialDeployment`, `apps/controller/src/drivers/compute/kubernetes/index.ts:activateRevision`

Worker rechecks Source authorization on each activation. OpenShell OAuth requires eligible custody and a Provider-version readiness receipt. Sandbox starts the Harness; Compute publishes chat and delegated browser routes after authenticated readiness and workspace-node enrollment. Pending readiness delays activation; terminal errors fail it.

On Stop, Compute deletes the Sandbox and retains the saved target until Proxy confirms binding removal or absence. If cleanup keeps the Sandbox, Sandbox Driver removes the policy's Provider reference before Proxy detaches it. Proxy retires its delivery copy and profile after the last detach. OpenShell custody retains the authoritative Provider until Source DELETE.

### 5. Withdraw an Agent binding

`packages/occ/src/agent-credential-withdrawal.ts:withdrawAgentCredentialSource`, `apps/controller/src/worker.ts:processCredentialWithdrawal`, `apps/controller/src/drivers/compute/kubernetes/index.ts:withdrawCredentialSource`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:removeDeployment`

OCC checks exact `agent:operate`, records withdrawal and queues reconciliation; Worker rechecks the requester.

On OpenShell, [withdrawal](../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts) preserves independent grants and rejects overlaps. Only withdrawal accepts an older literal Plugin read without its `HEAD` denial. If the read stays, the Sandbox adds the denial. Proxy detaches the binding from its recorded target and confirms a `REVOKED` receipt or Sandbox absence. Unconfirmed removal remains pending with `DEPENDENCY_UNAVAILABLE`.

On Box, withdrawing the model Source blocks new OCC HTTP chats. Withdrawing only a direct or GitHub Source leaves the model eligible for chat. After any withdrawal, refresh checks refuse delivery for every Source on that revision. The Pod can still use cached material. Stop Agent and confirm the Pod and its copies are gone to complete withdrawal.

A separate [Gateway startup binding](../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent) to the same static Source also requires runtime retirement, even after Proxy detaches its copy.

Worker derives active bindings from the revision and confirmed withdrawals, omitting revoked optional Plugin bindings. Pending withdrawal, a missing required model, or failed readiness blocks activation. OpenShell Proxy waits until the loaded policy and Provider fingerprint agree.

With OCC custody, OpenShell Proxy retires copies and profiles after the last detach. With OpenShell custody, the authoritative Provider and profile remain in the Workspace. CredentialService retains the Source credential. Already-sent requests can complete. See the [same-name detach limit](../reference/credential-sources.md#implementation-status).

<a id="2-update-a-source"></a>
<a id="5-retire-a-source"></a>

### 6. Update or retire a Source

`packages/occ/src/managed-credential-sources.ts:updateManagedCredentialSource`, `packages/occ/src/managed-credential-sources.ts:deleteCredentialSource`

OCC checks exact Source permission and dispatches static replacement to CredentialService. OpenShell can replace keys during use; Box returns `409` for active or retained revisions. Changing or removing the provider preset requires an unbound Source and separate request.

#### Deliver Source updates

`apps/controller/src/composition/credential-service.ts:installCredentialServiceDriver`, `apps/controller/src/drivers/credential-service/occ/driver.ts:updateSource`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:notifyCredentialUpdated`

Before each push, CredentialService authorizes the recipient Agent's `operate`. Static and OAuth pushes check the pushed Source only, since a lost grant elsewhere is that Source's withdrawal; GitHub App pushes check every active binding. A denial refuses delivery (`iam_authorization_denied`).

With OCC custody, OpenShell Proxy uses trusted Namespace placement. It checks each Provider’s recipients and reads its resource version before resolving the Source. It rechecks recipients before writing against that version. Withdrawal can still race with the write.

For a matching Source version, Proxy lists recipients again after resolution and checks active recipients’ authorization and serving receipts without rewriting the Provider. Versionless repairs rewrite copies until the Source version changes. Earlier writes stand.

For rotating OAuth and GitHub tokens, the [Box Proxy](../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts) reads the refresh Secret before resolving the token. On conflict it rechecks authority and reads both again.

With OpenShell custody, CredentialService updates the authoritative Workspace Provider. Proxy checks its new resource version. OpenShell updates attached Sandboxes.

Delivery failure leaves committed material in custody. PATCH audits the update and failure separately and returns `503 DEPENDENCY_UNAVAILABLE`. OAuth leaves the old schedule due and retries the committed version without exchanging the rotated grant again.

<a id="6-issue-and-renew-a-github-installation-token"></a>

#### Issue and renew a GitHub installation token

[Register the Client](../../packages/occ/src/credential-client-administration.ts) for the selected GitHub accounts or the installation in the configured registry. The Source references this Client for renewal. Agents never receive its key.

[Admission](agent-repository-credentials.md) resolves the installation, repositories and permissions. Reuse requires the same Namespace, CredentialService, Client and scope. One permission map covers the token. Sandboxes enforce routes.

Before issuance, [OCC checks the scope](../../apps/controller/src/connections/github-app-enrollment.ts) against current grants. Each store locks the Client before publication. For Console grants it also compares the reviewed policy version under lock. Removing and restoring a grant during enrollment requires a new request.

- [OCC](../../apps/controller/src/drivers/credential-service/occ/driver.ts) releases the database connection before contacting GitHub. The [issuer](../../apps/controller/src/connections/github-app-issuer.ts) mints by ID or verifies the installation owner before minting by name. OCC checks IDs, permissions, expiry and repository limits. It attempts revocation after a known refusal. If the commit outcome is uncertain, verify registration before retrying.
- [OpenShell](../../apps/controller/src/drivers/credential-service/openshell/github-app.ts) records Provider ownership, Workspace Secret reference, repository IDs and permissions. OCC checks the version again before enabling independent renewal. The Gateway signs and renews. [Deployment](../../apps/controller/src/drivers/credential-service/openshell/provider.ts) waits on temporary failures, returns `GITHUB_APP_CONFIGURATION_REQUIRED` for configuration or reauthorization failures, and permits withdrawal.

OCC scans every five seconds. Box starts renewal at half usable lifetime, bounded to 45–120 seconds; older receipts and other paths use 45 seconds. Locked renewal rechecks repository grants and limits and mints by verified ID. A new token needs 60 usable seconds; a different, shorter-lived or insufficient token defers renewal to 45 seconds, preserving usable scoped tokens. Delivery may miss expiry. Pending retries alternate with due minting; [Box delivery](../../apps/controller/src/composition/credential-service.ts) remains pending for excluded routes. Proxy checks recipients.

CredentialService saves a shorter deadline for the same token even on cancellation. For an expired or rejected token it closes local access before trying revocation. Proxy sends an inert replacement. On receipt the Pod daemon retires the old version and refuses Git and API lookups at expiry. Box may use its cache until refresh or provider refusal.

A rejected grant blocks its replacement, including manual rotation, until confirmed revocation or provider expiry plus skew. Other Sources continue. Upgrade verifiers first. Drain old writers before enabling new ones. Settle rejected grants before rollback because older code can drop retry state or reject expired projections. Shutdown drains GitHub and [OAuth](connection-templates.md#5-renew-the-grant) scans before closing PostgreSQL.

OCC retries retirement after deployment-created Git Sources lose their last blocking reference, preserving manual Sources and shared Clients. Removing a Provider stops renewal. Issued tokens may remain valid until expiry.

#### Retry delivery

`apps/controller/src/http/credential-sources.ts:pushAgentCredentials`, `packages/occ/src/agent-credential-retry.ts:pushAgentCredentials`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:notifyCredentialUpdated`

For an Agent credential push, OCC selects unwithdrawn bindings from the active revision. It checks caller `agent:operate` and exact `credential_source:update`, plus Agent service-principal `credential_source:operate`, for the entire request before notifying Proxy.

Principal denials request restored access and name only selected or readable Sources.

OCC sends Proxy each authorized Source reference and CredentialService-bound resolver. For OCC custody, Proxy retries the conditional update and verifies serving receipts, including stale targets at the same version. The update can affect other Agents using that Provider. With OpenShell custody, Proxy checks the Provider and renewal status. Verify delivery in the running Sandbox. OCC reports `succeeded`, `resolution_failed`, or `delivery_failed` per Source. See [verification scope](../reference/credential-sources.md#implementation-status).

#### Retire the Source

OCC returns `409` while Agent, revision, deployment, provisioning or Plugin slot references block removal. When they clear, OCC records any OAuth revocation intent. For OCC custody, Proxy retires delivery copies before CredentialService removes custody. Proxy failure returns `503` and retains custody for retry. Worker retries pending OAuth retirement. For OpenShell custody, CredentialService deletes the authoritative Provider and profile. See the [static custody flow](credential-service-static-custody.md#4-retire-the-source).

### 7. Enroll a Codex PAT Source

`packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`, `packages/occ/src/plugin-discovery.ts:withPluginDiscoveryCredential`, `apps/controller/src/drivers/plugin/hosted-catalog.ts`

A caller enrolls the PAT as a static Source with the `codex-pat` preset. OCC uses the ordinary Source creation grant, and CredentialService stores the material. Hosted Apps resolves the authorized Source and the Plugin Driver verifies the account with the issuer. Agent admission records the Source for selected Proxy delivery. See [Enroll a Codex PAT Source](../guides/deploy/credential-lifecycle.md#enroll-a-codex-pat-source).

## Debugging and Verification

The [staged integration](../../tests/integration/postgres-staged-agent-credential-binding.test.ts) checks mixed model and direct admission, DELETE, Stop and withdrawal through Fastify and PostgreSQL with controlled Kubernetes and OpenShell transports. The [Worker integration](../../tests/integration/postgres-worker-agent-revision-credential-sources.test.ts) models attachments to check PATCH, retry authorization and Proxy receipts. See [custody verification](credential-service-static-custody.md#debugging-and-verification).

For retry failures, audit and `credential.resolution_failed` or `credential.delivery_failed` logs identify Namespace, Source, request and error code without credentials or backend errors.

## Related docs

- [Credential sources](../reference/credential-sources.md)
- [Managed static Sources](../reference/credential-sources/managed-static.md)
- [Credential custody](credential-service-static-custody.md)

[Refresh flow history](https://github.com/openclaw/openclaw-enterprise/blob/2ed738ba4cb4c54802879a4c41ca98221f9716e8/docs/flows/credential-source-refresh.md) records the retired implementation.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04 03:21: Trace Plugin HEAD denials and withdrawal of older rules. (authoring-run/376f888b-5beb-4300-99ab-3b69ed78914d - 2136eb9482898fd0f99b9f7aef72370244dc5bc6)
- 2026-12-04 00:56: Link OpenShell custody to production startup. (authoring-run/8f708615-944f-49a1-b7d7-26d762f2e9c4 - c724b0760a6723f2a39c97505f4676bb20e91c65)

- 2026-12-03 18:59: Reconcile OpenShell issuance with OCC Box renewal and rejected-grant recovery. (authoring-run/554ced89-ec77-415c-9e80-78bb7d72a331 - 8f970020a1e93918b279bfdf16b479d36dd1a69a)

Earlier entries are preserved in [credential source lifecycle documentation history](credential-source-lifecycle/history.md).
