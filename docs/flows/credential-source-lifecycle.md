---
created: "2026-09-26"
updated: 2026-12-03
last_updated_session: authoring-run/134cd6d2-3858-41ae-805a-064a7a61defc
---

# Credential source lifecycle flow

## Overview

OpenClaw Control Plane (OCC) saves [authorized Source policies](../reference/credential-sources.md#intended-credential-flow) in the Agent revision. Compute, Worker, Sandbox and Credential Proxy prepare delivery before Harness startup. See [current limits](../reference/credential-sources.md#implementation-status).

## Entry Points

- Trigger: register, bind, deploy, withdraw, update, retry delivery for, or retire a managed credential Source.
- Source: `packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`
- Source: `packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`
- Source: `packages/occ/src/agent-credential-retry.ts:pushAgentCredentials`
- Context: a ready Namespace, selected TokenService, Sandbox and Credential Proxy, and the caller's and Agent's required Source permissions.

## Flow

```mermaid
graph TD
  Select["<b>OCC</b><br/>Authorize create and validate optional Template"] --> Register["<b>TokenService</b><br/>Store credential and Source"]
  Register --> Associate["<b>OCC</b><br/>Grant creator access and audit"]
  Associate --> Kind{"Template-associated Source?"}
  Kind -->|Yes| Discover["<b>OCC</b><br/>Resolve the Template for a model,<br/>Plugin or direct binding"]
  Kind -->|No, model preset| Admit["<b>OCC</b><br/>Authorize Sources and save policies"]
  Discover --> Admit
  Admit --> Target["<b>Compute</b><br/>Create idle Sandbox"]
  Target --> Delivery["<b>Worker and Proxy</b><br/>Authorize delivery"]
  Delivery --> Ready["<b>Compute and Sandbox</b><br/>Apply and verify policy"]
  Ready --> Activate["<b>Worker and Sandbox</b><br/>Reauthorize and start Harness"]
  Activate --> Traffic["<b>Compute</b><br/>Verify runtime and publish routes"]
  Traffic -->|rotation allowed| Update["<b>TokenService</b><br/>Commit replacement credential"]
  Update --> Notify["<b>Proxy</b><br/>Update delivery copy or<br/>verify native Provider"]
  Notify -->|delivery failed| Retry["<b>Operator</b><br/>Request manual retry"]
  Retry --> Preflight["<b>OCC</b><br/>Authorize all selected Sources"]
  Preflight -->|authorized| Notify
  Preflight -->|ineligible or denied| Reject["<b>OCC</b><br/>Reject before delivery"]
  Traffic --> Deny["<b>OCC</b><br/>Record pending withdrawal"]
  Deny -->|Box| Retire["<b>Operator</b><br/>Stop the Agent"]
  Retire -->|Pod and copies gone| Complete
  Deny -->|OpenShell| WithdrawalTarget{"Sandbox exists?"}
  WithdrawalTarget -->|Present| Policy["<b>Sandbox Driver</b><br/>Apply and verify reduced policy"]
  WithdrawalTarget -->|Confirmed absent| Complete
  WithdrawalTarget -->|Unconfirmed| Pending
  Policy --> Detach["<b>Credential Proxy</b><br/>Detach exact binding"]
  Detach --> Receipt{"Detach receipt REVOKED?"}
  Receipt -->|No| Pending["<b>Worker</b><br/>Keep pending and retry"]
  Pending --> WithdrawalTarget
  Receipt -->|Yes| Complete["<b>Worker and Proxy</b><br/>Confirm Proxy removal"]
```

## Execution Trace

### 1. Register a source

`packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`

OCC checks `credential_source:create` and validates the Static Template, if any. TokenService [stores the credential](token-service-static-custody.md). OCC grants access, audits creation and returns nonsecret Source metadata.

OpenShell TokenService enforces the [size limit](../reference/credential-sources/openshell.md#static-sources) before importing profiles or changing Providers.

Ordinary metadata reads need only a Sandbox network rule. The [protected metadata Source](../reference/credential-sources/protected-repository-metadata.md) is deprecated.

For a confidential OAuth or GitHub App Client with OpenShell custody, [`OpenShellClientSecrets.prepare`](../../apps/controller/src/drivers/token-service/openshell/workspace-secret.ts) identifies the Workspace. OCC holds the Client lock through publication and records the Secret ID. The Driver checks the Workspace and Secret IDs before use. The Worker removes matching orphans without reading their values. A possible late write keeps the reservation until cleanup or confirmed Workspace removal during Namespace teardown.

For Template consent, OCC checks the selected owner’s renewal support before
offering a Client. The OpenShell preview uses
`apps/controller/src/drivers/token-service/openshell/refresh.ts:supportsOpenShellRenewal`.
[Source metadata](../reference/credential-sources.md#read-and-list-sources)
retains the original Template version and Client.
[Reconnect](../reference/connection-templates.md#reconnect-an-incompatible-grant) if that version lacks configuration.

Both Drivers use [`buildOAuthSource`](../../apps/controller/src/drivers/token-service/source-metadata.ts)
to record the account, consent and scopes.
In [`OpenShellTokenServiceDriver.enrollOAuth`](../../apps/controller/src/drivers/token-service/openshell/driver.ts),
the Driver commits the Provider identity on a registering Source. In a second
transaction, the Driver and [Provider store](../../apps/controller/src/drivers/token-service/openshell/provider.ts)
check the same Workspace, Provider and Client before enabling renewal. The
Gateway can then refresh independently. The [Driver guide](../../apps/controller/src/drivers/token-service/openshell/README.md)
explains how the files divide this work.

A TokenService Driver can return an OAuth Source in `registering` while it waits
for OCC to finish enrollment. In `packages/occ/src/oauth-consent.ts:publishOAuthSource`,
OCC changes that Source to `ready` in the same transaction that records consent
and applies any creator binding. Browser consent grants the owner access to
that exact Source. Device login uses the configured creator role, if any.
Before publication, OCC rechecks the caller's session and permissions. A failed
transaction leaves the Source unavailable. An administrator can retire it.

#### Device authorization and configuration

`packages/occ/src/device-authorization-flow.ts:createDeviceAuthorizationFlow`

OCC binds the login to the actor, Namespace, optional Agent and TokenService
instance. It claims the session in PostgreSQL before polling. After exchange,
the Driver calls OCC to check Agent and Source permissions, session version,
expiry and TokenService ownership before storing the Source. A login that expires
during enrollment cannot publish a registering Source. Closing a completed
session leaves the authorized Source available.

GitHub App Sources follow the [issuance and renewal flow](#issue-and-renew-a-github-installation-token).

<a id="3-bind-and-admit-an-agent-revision"></a>

### 2. Bind and admit an Agent revision

`packages/occ/src/harness-auth.ts:authorizeHarnessAuthSource`, `packages/occ/src/agent-credential-access.ts:authorizeAgentCredentialSources`, `packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`, `apps/controller/src/composition/model-credential-presets.ts:resolveModelCredentialPreset`

OCC checks each Source’s readiness, owner, Namespace and permissions for the caller and Agent.

OCC selects the model Source by `harnessAuth.sourceId`, regardless of binding order. For [custom model endpoints](../reference/credential-sources/managed-static.md#custom-openai-compatible-endpoints), OpenShell requires a Static Template and a DNS host. Dedicated Codex supports Responses on an approved HTTPS port. Dedicated OpenClaw supports Responses or Chat Completions on port 443. OCC derives the exact inference POST from the selected protocol and base URL. Saved grants and derived requests must fit the Installation ceiling. A matching plaintext request can still receive the key on OpenShell.

[Direct bindings](../reference/credential-sources.md#bind-a-source-to-an-agent) require a different Source, a Sandbox and a Static Template or configured manual OAuth Template with explicit methods and DNS hosts on port 443. Each direct binding names its Source and environment variable. OCC rejects reserved or duplicate `credentialSources[].environment` names, collisions with Secret bindings or normalized Configuration variables, and direct requests matching public Plugin or repository requests. OAuth also requires active matching consent.

OCC saves the integration’s [credential header](../reference/drivers/credential-proxy.md#properties) on each approved request and keeps network grants separate.

- [OpenShell](../../apps/controller/src/composition/openshell-credential-admission.ts) renders direct destinations with `binary: "/**"`, so any process may use them without a saved Agent rule. HTTP rules replace port 443 of exact saved rules and keep approved model requests; a wildcard rule covering the host on port 443 is refused. The compiler denies `HEAD` on direct `GET`-only routes, including subtree bases. Admission rejects conflicting `HEAD` grants on new revisions. Saved policies still compile for withdrawal and Stop. Proxy verifies the denials. A REST Plugin `GET` also permits `HEAD`. A Static Template or manual OAuth Template with `methods` must cover `HEAD` on that host, port and full path.
- [Strands Box](strands-box-companion.md#managed-source-startup) pairs a dedicated Codex Agent with its static OpenAI preset Source through `agentGrants`. The only model route is `POST api.openai.com:443/v1/responses`. The [Box qualifier](../../apps/controller/src/composition/strands-box-credential-admission.ts) admits direct routes on configured port-443 endpoints. It rejects prefixes overlapping another binding or public route. Network and injection policies both use `subject: "agent"`.

OCC rechecks model, Plugin and direct Template versions together. A mismatch returns `409`. After the final Template read, OCC rechecks the selected Drivers before asking State to create the revision. [PostgreSQL State](../../packages/occ/src/state/postgres-state.ts) locks every frozen Template version through commit or returns `409`. The revision saves the versions and approved requests. Later Template edits require a new deployment to change those requests.

<a id="4-resolve-the-source-at-dispatch"></a>
<a id="pending-native-integration"></a>

### 3. Prepare credential delivery

`apps/controller/src/drivers/compute/kubernetes/index.ts:prepareRevisionWorkloads`, `apps/controller/src/worker.ts:configureCredentialDeployment`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:configureDeployment`

Compute opens authenticated operator enrollment on an idle Sandbox without model routes. Worker rechecks caller and Agent access, matches Source identity, type and TokenService to the revision, and refuses withdrawn or unavailable Sources. Proxy resolves only admitted Sources.

With OCC custody, Worker resolves each Source at most once per preparation. OpenShell Proxy checks the current Source version independently before attaching each Provider. On mismatch, activation waits for fresh delivery. A static Source update can refresh the copy. Each binding gets a fresh placeholder.

For [OpenShell custody](../reference/credential-sources/openshell.md), `apps/controller/src/drivers/token-service/openshell/driver.ts:resolveNativeProvider` verifies Source, Workspace, and Provider identity. Proxy attaches that Provider. `apps/controller/src/drivers/sandbox/openshell/driver.ts:prepareStagedHarness` maps its Source-specific supervisor placeholder to the binding's environment and removes the internal variable before starting the Harness. Dedicated OpenClaw records verified placeholders in worker tool data (`directCredentialPlaceholders`); no OCE code reads them yet.

Worker authenticates the Box launcher and verifies access and projections before release. Box reads direct tokens from `credsd://api_<N>`, keeping them out of the launcher environment. Static tokens stay fixed in `-material` without `expires_at`. Box reloads OAuth from `-refresh`. Each complete mounted file (`material.json` or `tokens.json`) must fit within 64 KiB.

For every process in the Sandbox, admission freezes [three OAuth requests](../reference/credential-sources.md#codex-account-model-requests) or [seven base PAT requests](../reference/credential-sources/managed-static.md#codex-pat). [Enabled hosted plugins](agent-plugins.md#2-admit-an-immutable-plugin-deployment) add exact requests for managed PATs. Both use placeholders. Worker projects trusted OAuth account metadata.

Sandbox rejects overlapping public routes and unsupported broad Plugin grants. [Managed MCP](../reference/drivers/credential-proxy.md) limits RPCs and tools to the approved endpoint. For Git, Proxy checks the full policy, allowing name-only rules for approved attached Providers. OpenShell derives each policy request ID from the Agent revision and Sandbox resource version. Compute waits for Sandbox policy and Proxy readiness.

### 4. Activate and stop the Agent

`apps/controller/src/worker.ts:authorizedCredentialDeployment`, `apps/controller/src/drivers/compute/kubernetes/index.ts:activateRevision`

Worker rechecks Source authorization before each activation attempt. On OpenShell, OAuth requires eligible custody and a readiness receipt for the Provider version. Sandbox starts the Harness. Compute publishes user chat and delegated browser routes after authenticated runtime readiness and workspace-node enrollment. A pending readiness result delays activation. A terminal error fails the operation.

On Stop, Compute deletes the Sandbox and retains the saved target until Proxy confirms binding removal or absence. If cleanup keeps the Sandbox, Sandbox Driver removes the policy's Provider reference before Proxy detaches it. Proxy retires its delivery copy and profile after the last detach. OpenShell custody retains the authoritative Provider until Source DELETE.

### 5. Withdraw an Agent binding

`packages/occ/src/agent-credential-withdrawal.ts:withdrawAgentCredentialSource`, `apps/controller/src/worker.ts:processCredentialWithdrawal`, `apps/controller/src/drivers/compute/kubernetes/index.ts:withdrawCredentialSource`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:removeDeployment`

OCC checks exact `agent:operate`, records pending withdrawals, and queues reconciliation. Worker rechecks the requester.

On OpenShell, Sandbox verifies the reduced injection policy and preserves independent, non-overlapping network grants. An overlapping retained grant prevents confirmed native reduction. Proxy detaches the binding from its recorded target and confirms a `REVOKED` receipt or Sandbox absence. Unconfirmed removal remains pending with `DEPENDENCY_UNAVAILABLE`.

On Box, withdrawing the model Source blocks new OCC HTTP chats. Withdrawing only a direct or GitHub Source leaves the model eligible for chat. After any withdrawal, refresh checks refuse delivery for every Source on that revision. The Pod can still use cached material. Stop the Agent and confirm the Pod and its copies are gone to complete withdrawal.

A separate [Gateway startup binding](../reference/credential-sources/withdrawal.md#withdraw-a-source-from-an-agent) to the same static Source also requires runtime retirement, even after Proxy detaches its copy.

Worker derives active bindings from the revision and confirmed withdrawals, omitting revoked optional Plugin bindings. Pending withdrawal, a missing required model, or failed readiness blocks activation. OpenShell Proxy waits until the loaded policy and Provider fingerprint agree.

With OCC custody, OpenShell Proxy retires copies and profiles after the last detach. With OpenShell custody, the authoritative Provider and profile remain in the Workspace. TokenService retains the Source credential. Already-sent requests can complete. See the [same-name detach limit](../reference/credential-sources.md#implementation-status).

<a id="2-update-a-source"></a>
<a id="5-retire-a-source"></a>

### 6. Update or retire a Source

`packages/occ/src/managed-credential-sources.ts:updateManagedCredentialSource`, `packages/occ/src/managed-credential-sources.ts:deleteCredentialSource`

OCC checks permission on the exact Source and dispatches static credential replacement to its TokenService owner. OpenShell can replace a static key during use. Box returns `409` while an active or retained revision uses the static Source. Changing or removing the provider preset requires an unbound Source and a separate request.

#### Deliver Source updates

`apps/controller/src/composition/token-service.ts:installTokenServiceDriver`, `apps/controller/src/drivers/token-service/occ/driver.ts:updateSource`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:notifyCredentialUpdated`

Before each push, TokenService authorizes the recipient Agent's `operate`. Static and OAuth pushes check the pushed Source only, since a lost grant elsewhere is that Source's withdrawal; GitHub App pushes check every active binding. A denial refuses delivery (`iam_authorization_denied`).

With OCC custody, OpenShell Proxy uses trusted Namespace placement. It checks each Provider’s recipients and reads its resource version before resolving the Source. It rechecks recipients before writing against that version. Withdrawal can still race with the write.

For a matching Source version, Proxy lists recipients again after resolution and checks active recipients’ authorization and serving receipts without rewriting the Provider. Versionless repairs rewrite copies until the Source version changes. Earlier writes stand.

For rotating OAuth and GitHub tokens, the [Box Proxy](../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts) reads the refresh Secret before resolving the token. On conflict it rechecks authority and reads both again.

With OpenShell custody, TokenService updates the authoritative Workspace Provider. Proxy checks its new resource version. OpenShell updates attached Sandboxes.

Delivery failure leaves committed material in custody. PATCH audits the update and failure separately and returns `503 DEPENDENCY_UNAVAILABLE`. OAuth leaves the old schedule due and retries the committed version without exchanging the rotated grant again.

<a id="6-issue-and-renew-a-github-installation-token"></a>

#### Issue and renew a GitHub installation token

[Register the Client](../../packages/occ/src/credential-client-administration.ts)
with the installation token URL from the [registry](../../apps/controller/src/drivers/repo/github/access/registry.ts).
Key rotation preserves this URL. To register before granting access, set
`repositories: []` and omit `installationAccess`.

At deployment, OCC checks the Namespace registry, Installation ceiling and
Agent grants. Reuse requires the same TokenService, Client, App, installation,
repositories and token permissions. Read-only deployments request read access.
One permission map covers all repositories. Each Sandbox enforces its own routes.

- The [OCC Driver](../../apps/controller/src/drivers/token-service/occ/driver.ts)
  signs with the private store key. Its [issuer](../../apps/controller/src/drivers/token-service/github-app-issuer.ts)
  checks scope and expiry. The API renews within 45 seconds of expiry and retries
  pending delivery. Proxy checks attached recipients.
  [Box delivery](../../apps/controller/src/composition/token-service.ts) stays
  pending if the registry or Installation ceiling excludes a saved route.
- The [OpenShell Driver](../../apps/controller/src/drivers/token-service/openshell/github-app.ts)
  records Provider ownership, configures the Workspace Secret reference,
  repository IDs and permissions, then confirms issuance before publication.
  The Gateway signs and renews independently. GitHub enforces token scope.
  [Deployment](../../apps/controller/src/drivers/token-service/openshell/provider.ts)
  waits through temporary failures. Configuration or reauthorization failures
  return `GITHUB_APP_CONFIGURATION_REQUIRED` immediately. Withdrawal still works.

OCC retires deployment-created Git Sources after their last blocking reference
clears. It retries incomplete removal and preserves manual Sources and shared
Clients. Removing a Provider stops renewal. Issued tokens can remain valid until expiry.

#### Retry delivery

`apps/controller/src/http/credential-sources.ts:pushAgentCredentials`, `packages/occ/src/agent-credential-retry.ts:pushAgentCredentials`, `apps/controller/src/drivers/credential-proxy/openshell/driver.ts:notifyCredentialUpdated`

For an Agent credential push, OCC selects unwithdrawn bindings from the active revision. It checks caller `agent:operate` and exact `credential_source:update`, plus Agent service-principal `credential_source:operate`, for the entire request before notifying Proxy.

A principal denial requests restored access and names only explicitly selected or readable Sources.

OCC sends Proxy each authorized Source reference and TokenService-bound resolver. For OCC custody, Proxy retries the conditional update and verifies serving receipts, including stale targets at the same version. The update can affect other Agents using that Provider. With OpenShell custody, Proxy checks the Provider and renewal status. Verify delivery in the running Sandbox. OCC reports `succeeded`, `resolution_failed`, or `delivery_failed` per Source. See [verification scope](../reference/credential-sources.md#implementation-status).

#### Retire the Source

OCC returns `409` while Agent, revision, deployment, provisioning or Plugin slot references block removal. When they clear, OCC records any OAuth revocation intent. For OCC custody, Proxy retires delivery copies before TokenService removes custody. Proxy failure returns `503` and retains custody for retry. Worker retries pending OAuth retirement. For OpenShell custody, TokenService deletes the authoritative Provider and profile. See the [static custody flow](token-service-static-custody.md#4-retire-the-source).

### 7. Enroll a Codex PAT Source

`packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`, `packages/occ/src/plugin-discovery.ts:withPluginDiscoveryCredential`, `apps/controller/src/drivers/plugin/hosted-catalog.ts`

A caller enrolls the PAT as a static Source with the `codex-pat` preset. OCC uses the ordinary Source creation grant, and TokenService stores the material. Hosted Apps resolves the authorized Source and the Plugin Driver verifies the account with the issuer. Agent admission records the Source for selected Proxy delivery. See [Enroll a Codex PAT Source](../guides/deploy/credential-lifecycle.md#enroll-a-codex-pat-source).

## Debugging and Verification

The [staged integration](../../tests/integration/postgres-staged-agent-credential-binding.test.ts) checks mixed model and direct admission, DELETE, Stop and withdrawal through Fastify and PostgreSQL with controlled Kubernetes and OpenShell transports. The [Worker integration](../../tests/integration/postgres-worker-agent-revision-credential-sources.test.ts) models attachments to check PATCH, retry authorization and Proxy receipts. See [custody verification](token-service-static-custody.md#debugging-and-verification).

For retry failures, check the audit and `credential.resolution_failed` or `credential.delivery_failed` logs. They identify Namespace, Source, request and error code without credentials or backend errors.

## Related docs

- [Credential sources](../reference/credential-sources.md)
- [Managed static Sources](../reference/credential-sources/managed-static.md)
- [Credential custody](token-service-static-custody.md)

[Refresh flow history](https://github.com/openclaw/openclaw-enterprise/blob/2ed738ba4cb4c54802879a4c41ca98221f9716e8/docs/flows/credential-source-refresh.md) records the retired implementation.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-03 18:34: Trace Box delivery checks and GitHub App deployment failures. (authoring-run/134cd6d2-3858-41ae-805a-064a7a61defc - 10dd25fd13edde2861ad52614f573aaecc213513)

- 2026-12-03 17:45: For administrators: the Installation network ceiling no longer gates model credential routes on OpenShell.

- 2026-12-03 17:35: Clarify what a delivery retry verifies for each TokenService. (authoring-run/1fa47705-5132-4510-876f-a163fea555c9 - da849b9147d313e5fa49f0ee6faecdaffc4c4d19)

- 2026-12-03 17:30: Let every OpenShell process use the model routes.

- 2026-12-03 17:00: Let every OpenShell process use direct routes.

- 2026-12-03 11:04: Recheck active recipients on matching-version retries. (authoring-run/e311de7b-430e-4a8f-9e10-0c0a271d380f - 0df7f022171eb01df60c77b5e5d4492b519cb353)

- 2026-12-03 11:03: Document GitHub renewal alongside direct credential delivery. (authoring-run/dadfde48-c28d-42ac-bd22-79445950d6f7 - 0df7f022171eb01df60c77b5e5d4492b519cb353)

- 2026-12-03 10:48: Explain Client registration before repository selection. (authoring-run/f53865e8-8afd-45ed-9d35-7c6504394e4d - 6cf4e275a255a92f477b3277d00f6d157855929e)

- 2026-12-03 08:56: Trace the approved installation token URL from the repository registry to Client registration. (authoring-run/5e3164d1-7ff9-4777-8588-081cd3fa72bc - 1ad5d6d7c27efdd73a3bfee3a1d0a6c6d6b9fb29)

- 2026-12-03 07:53: Trace deployment permissions, Gateway issuance and automatic Git Source retirement. (authoring-run/1df9af31-ad00-4980-99f9-a98a64c3a53c - a49aabc680728be16bcb703c534cad00a3a0b664)

Earlier entries are preserved in [credential source lifecycle documentation history](credential-source-lifecycle/history.md).
