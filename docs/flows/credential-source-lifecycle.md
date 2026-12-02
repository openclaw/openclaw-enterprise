---
created: "2026-09-26"
updated: 2026-12-02
last_updated_session: authoring-run/14ce22b9-3e18-450c-916c-c4604ab75839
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
  Target --> Delivery["<b>Worker and Proxy</b><br/>Authorize and attach Provider"]
  Delivery --> Ready["<b>Compute and Sandbox</b><br/>Apply and verify policy"]
  Ready --> Activate["<b>Worker and Sandbox</b><br/>Reauthorize and start Harness"]
  Activate --> Traffic["<b>Compute</b><br/>Verify runtime and publish routes"]
  Traffic --> Update["<b>TokenService</b><br/>Commit replacement credential"]
  Update --> Notify["<b>Proxy</b><br/>Update delivery copy or<br/>verify native Provider"]
  Notify -->|delivery failed| Retry["<b>Operator</b><br/>Request manual retry"]
  Retry --> Preflight["<b>OCC</b><br/>Authorize all selected Sources"]
  Preflight -->|authorized| Notify
  Preflight -->|ineligible or denied| Reject["<b>OCC</b><br/>Reject before delivery"]
  Traffic --> Deny["<b>OCC</b><br/>Record withdrawal and deny use"]
  Deny --> WithdrawalTarget{"Sandbox exists?"}
  WithdrawalTarget -->|Present| Policy["<b>Sandbox Driver</b><br/>Apply and verify reduced policy"]
  WithdrawalTarget -->|Confirmed absent| Complete
  WithdrawalTarget -->|Unconfirmed| Pending
  Policy --> Detach["<b>Credential Proxy</b><br/>Detach exact binding"]
  Detach --> Receipt{"Detach receipt REVOKED?"}
  Receipt -->|No| Pending["<b>Worker</b><br/>Keep pending and retry"]
  Pending --> WithdrawalTarget
  Receipt -->|Yes| Complete["<b>Worker and Proxy</b><br/>Record revocation<br/>Retire unused delivery copy"]
```

## Execution Trace

### 1. Register a source

`packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`

OCC checks `credential_source:create` and validates any static Template. TokenService creates the Source and stores the credential privately. OCC grants the creator access, audits completion, and returns nonsecret metadata. See the [custody flow](token-service-static-custody.md) for failures between commits.

The OpenShell TokenService checks a static credential against the [native size limit](../reference/credential-sources/managed-static.md#preview-openshell-custody) before importing a Provider profile or changing a Provider.

The deprecated legacy Proxy still exposes a separate [protected metadata Source](../reference/credential-sources/protected-repository-metadata.md). Credential 1.0 retires it; ordinary metadata reads have only a Sandbox network rule.

After [Template consent](connection-templates.md#3-authorize-the-account-in-the-browser), TokenService saves the grant, [original Template version and client](../reference/credential-sources.md#read-and-list-sources).

#### Device authorization and configuration

`packages/occ/src/device-authorization-flow.ts:createDeviceAuthorizationFlow`

OCC binds the private login session to the actor, Namespace, optional Agent,
and selected TokenService instance. Before polling the provider, OCC claims the
session in PostgreSQL. Before grant exchange, OCC rechecks Agent and Source
creation permissions, session version, expiry, and TokenService ownership.
TokenService exchanges the grant and saves the Source. Cancelling a pending
login creates no Source. Closing a completed session leaves the authorized
Source available.

GitHub App Sources follow the [issuance and renewal flow](#issue-and-renew-a-github-installation-token).

<a id="3-bind-and-admit-an-agent-revision"></a>

### 2. Bind and admit an Agent revision

`packages/occ/src/harness-auth.ts:authorizeHarnessAuthSource`, `packages/occ/src/agent-credential-access.ts:authorizeAgentCredentialSources`, `packages/occ/src/agent-deployment-admission.ts:createAgentDeploymentAdmission`, `apps/controller/src/composition/model-credential-presets.ts:resolveModelCredentialPreset`

OCC checks each Source’s readiness, owner, Namespace and permissions for the caller and Agent.

For [model requests](../reference/credential-sources/managed-static.md#native-model-requests), OCC checks the destination against the preset or static Bearer Template. Saved grants and derived requests must fit the Installation ceiling.

[Direct bindings](../reference/credential-sources.md#bind-a-source-to-an-agent) require a Sandbox and a static Bearer or verified manual OAuth Template with explicit methods and DNS hosts on port 443. OCC rejects reserved `credentialSources[].environment` names and collisions with Secret bindings or normalized Configuration variables, including aliases. OCC uses the Source ID to identify the consumer. For OpenShell, HTTP rules replace the port grant for one executable per destination. Whole-Agent Sandboxes use `subject: "agent"`. The built-in OpenShell and Strands Box Drivers refuse direct delivery.

[OpenShell](../../apps/controller/src/composition/openshell-credential-admission.ts) rejects ambiguous or unsupported policies. It permits `HEAD` under a Plugin `GET` rule. For manual OAuth, the Template must cover `HEAD` on that host, port and full path.

OCC rechecks all model, Plugin and direct Template versions together. A mismatch returns `409`. After the final Template read, OCC rechecks the selected Drivers before asking State to create the revision. [PostgreSQL State](../../packages/occ/src/state/postgres-state.ts) locks every model, Plugin and direct Template version of the revision through commit, without waiting, or returns `409`. The revision saves that version and the exact model POST.

[Strands Box](strands-box-companion.md#managed-source-startup) `agentGrants` pairs the dedicated Codex Agent with its preset OpenAI Source. Both policies grant [Responses](../../apps/controller/src/drivers/sandbox/strands-box-model.ts) to `subject: "agent"`. Worker authenticates the launcher before delivery and rechecks access before release.

<a id="4-resolve-the-source-at-dispatch"></a>
<a id="pending-native-integration"></a>

### 3. Prepare credential delivery

`apps/controller/src/drivers/compute/kubernetes/index.ts:prepareRevisionWorkloads`, `apps/controller/src/worker.ts:configureCredentialDeployment`, `apps/controller/src/drivers/credential-proxy/openshell.ts:configureDeployment`

Compute opens authenticated operator enrollment on an idle Sandbox without model routes. Worker rechecks caller and Agent access, matches Source identity, type and TokenService to the revision, and refuses withdrawn or unavailable Sources. Proxy resolves only admitted Sources.

With OCC custody, Proxy reuses Providers without renewal. For new Providers, it resolves each Source at most once and creates one Provider per projection. Each binding gets a fresh placeholder. Proxy cleans up failed attachments. OpenShell refuses to delete attached Providers.

For [OpenShell custody](../reference/credential-sources/managed-static.md#preview-openshell-custody), `apps/controller/src/drivers/token-service/openshell.ts:resolveNativeProvider` verifies Source, Workspace and Provider identity before Proxy attaches the Provider. `apps/controller/src/drivers/sandbox/openshell.ts:prepareStagedHarness` maps the supervisor placeholder to the binding’s environment variable and removes the internal variable. Dedicated OpenClaw sets verified direct placeholders as their variables in the worker process and records them in the worker execution tool data (`directCredentialPlaceholders`); no OCE helper or skill reads that entry yet.

For one stock executable, admission freezes [three OAuth requests](../reference/credential-sources.md#codex-account-model-requests) or [seven base PAT requests](../reference/credential-sources/managed-static.md#codex-pat) within the Installation ceiling. [Enabled hosted plugins](agent-plugins.md#2-admit-an-immutable-plugin-deployment) add exact requests for managed PATs. Both use placeholders. Worker projects trusted OAuth account metadata.

Sandbox rejects overlapping public routes and unsupported broad Plugin grants. [Managed MCP](../reference/drivers/credential-proxy.md) limits RPCs and tools to the approved endpoint. For Git, Proxy checks the full policy, allowing name-only rules for approved attached Providers. OpenShell derives each policy request ID from the Agent revision and Sandbox resource version. Compute waits for Sandbox policy and Proxy readiness.

### 4. Activate and stop the Agent

`apps/controller/src/worker.ts:authorizedCredentialDeployment`, `apps/controller/src/drivers/compute/kubernetes/index.ts:activateRevision`

Before each activation attempt, Worker rechecks Source authorization for the selected Agent revision. OAuth requires eligible custody and a readiness receipt for the Provider version. Sandbox starts the Harness. Compute publishes user chat and delegated browser routes after authenticated runtime readiness and workspace-node enrollment. A pending readiness result delays activation. A terminal error fails the operation.

On Stop, Compute deletes the Sandbox and retains the saved target until Proxy confirms binding removal or absence. If cleanup keeps the Sandbox, Sandbox Driver removes the policy's Provider reference before Proxy detaches it. Proxy retires its delivery copy and profile after the last detach. OpenShell custody retains the authoritative Provider until Source DELETE.

### 5. Withdraw an Agent binding

`packages/occ/src/agent-credential-withdrawal.ts:withdrawAgentCredentialSource`, `apps/controller/src/worker.ts:processCredentialWithdrawal`, `apps/controller/src/drivers/compute/kubernetes/index.ts:withdrawCredentialSource`, `apps/controller/src/drivers/credential-proxy/openshell.ts:removeDeployment`

OCC checks exact `agent:operate`, records pending withdrawals, and queues reconciliation. Worker rechecks the requester. Sandbox verifies the reduced injection policy and preserves independent, non-overlapping network grants. An overlapping retained grant prevents confirmed native reduction. Proxy detaches the binding from its recorded target and confirms a `REVOKED` receipt or Sandbox absence. Unconfirmed removal remains pending with `DEPENDENCY_UNAVAILABLE`.

In the Box preview, withdrawing the model Source blocks new HTTP chats through OCC. Running processes can still use the route until an operator stops the Agent. Withdrawal remains pending until the Pod and credential copy are gone.

Worker derives active bindings from the revision and confirmed withdrawals, omitting revoked optional Plugin bindings. Pending withdrawal, a missing required model, or failed readiness blocks activation. Proxy remains pending until the loaded policy and Provider fingerprint agree.

With OCC custody, Proxy attempts to retire copies and profiles after detachment. OpenShell refuses deletion while a Sandbox still uses the copy. With OpenShell custody, the authoritative Provider and profile remain in the Workspace. TokenService retains the Source credential. Already-sent requests can complete. See the [same-name detach limit](../reference/credential-sources.md#implementation-status).

<a id="2-update-a-source"></a>
<a id="5-retire-a-source"></a>

### 6. Update or retire a Source

`packages/occ/src/managed-credential-sources.ts:updateManagedCredentialSource`, `packages/occ/src/managed-credential-sources.ts:deleteCredentialSource`

OCC checks permission on the exact Source and dispatches static credential replacement to its TokenService owner. An active Agent revision can keep using the Source during replacement. Changing or removing the provider preset requires an unbound Source and a separate request.

#### Deliver Source updates

`apps/controller/src/composition/token-service.ts:installTokenServiceDriver`, `apps/controller/src/drivers/token-service/occ.ts:updateSource`, `apps/controller/src/drivers/credential-proxy/openshell.ts:notifyCredentialUpdated`

For OCC custody, Proxy uses trusted Namespace placement. TokenService sends the
Source, committed version, and instance-bound resolver. Proxy resolves the
credential once for existing Providers, updates copies as needed, and checks
active Sandbox receipts. A versioned retry checks serving readiness for matching copies
without rewriting them.

With OpenShell custody, TokenService updates the authoritative Workspace Provider. Proxy checks its resource version after the update. OpenShell propagates the change to attached Sandboxes.

Delivery failure leaves committed material in custody. PATCH audits the update and failure separately and returns `503 DEPENDENCY_UNAVAILABLE`. OAuth leaves the old schedule due and retries the committed version without exchanging the rotated grant again.

<a id="6-issue-and-renew-a-github-installation-token"></a>

#### Issue and renew a GitHub installation token

`apps/controller/src/drivers/token-service/occ.ts:createGitHubAppSource`, `apps/controller/src/drivers/token-service/github-app-issuer.ts:mintInstallationToken`, `apps/controller/src/composition/token-service.ts:scheduleTokenServiceMaintenance`

OCC TokenService reads the registered GitHub App Client and checks Namespace readiness, registry grants, and the Installation `repositoryNetworkPolicyCeiling`, pinning any ceiling-qualified owner onto short-name selections. It releases the database connection before GitHub enrollment. If registry IDs are missing, the issuer checks the installation account with a signed App request, refuses an owner mismatch before requesting a token, and otherwise mints by repository name; with IDs it mints by ID. Both requests use verified HTTPS. TokenService verifies exact repository scope, IDs, permissions, expiry, and the Installation ceiling against GitHub's returned `owner/name` identities before saving the Source and private token under the Namespace and Client locks. If an unexpected response falls outside the ceiling or a known save failure occurs, TokenService attempts best-effort token revocation and persists no Source; an unknown commit outcome skips revocation. Deployment preparation skips reusable Sources whose full scope exceeds the ceiling and retires any newly enrolled Source whose verified scope does not match the Agent's admitted grants.

The API scans ready GitHub App Sources every five seconds. When a token is within 45 seconds of expiry, TokenService rechecks the registry and Installation ceiling, mints using verified IDs under the Source lock, commits a replacement, and notifies Proxy. Before renewal is due, a pending delivery record retries the same committed version across API restarts. The [OAuth scan](connection-templates.md#5-renew-the-grant) runs independently. Shutdown drains both scans before closing PostgreSQL.

#### Retry delivery

`apps/controller/src/http/credential-sources.ts:pushAgentCredentials`, `packages/occ/src/agent-credential-retry.ts:pushAgentCredentials`, `apps/controller/src/drivers/credential-proxy/openshell.ts:notifyCredentialUpdated`

For an Agent credential push, OCC selects unwithdrawn bindings from the active revision. It checks caller `agent:operate` and exact `credential_source:update`, plus Agent service-principal `credential_source:operate`, for the entire request before notifying Proxy.

A principal denial requests restored access and names only explicitly selected or readable Sources.

OCC sends Proxy each authorized Source reference and TokenService-bound resolver. For OCC custody, Proxy retries the conditional update and verifies serving receipts, including stale targets at the same version. The update can affect other Agents using that Provider. For OpenShell custody, success verifies Provider metadata; verify delivery on the running Sandbox. OCC reports `succeeded`, `resolution_failed`, or `delivery_failed` per Source. See [verification scope](../reference/credential-sources.md#implementation-status).

#### Retire the Source

OCC returns `409` while Agent, revision, deployment, provisioning or Plugin slot references block removal. When they clear, OCC records any OAuth revocation intent. For OCC custody, Proxy retires delivery copies before TokenService removes custody. Proxy failure returns `503` and retains custody for retry. Worker retries pending OAuth retirement. For OpenShell custody, TokenService deletes the authoritative Provider and profile. See the [static custody flow](token-service-static-custody.md#4-retire-the-source).

### 7. Enroll a Codex PAT Source

`packages/occ/src/managed-credential-sources.ts:createManagedCredentialSource`, `packages/occ/src/plugin-discovery.ts:withPluginDiscoveryCredential`, `apps/controller/src/drivers/plugin/hosted-catalog.ts`

A caller enrolls the PAT as a static Source with the `codex-pat` preset. OCC uses the ordinary Source creation grant, and TokenService stores the material. Hosted Apps resolves the authorized Source and the Plugin Driver verifies the account with the issuer. Agent admission records the Source for selected Proxy delivery. See [Enroll a Codex PAT Source](../guides/deploy/credential-lifecycle.md#enroll-a-codex-pat-source).

## Debugging and Verification

The [staged integration](../../tests/integration/postgres-staged-agent-credential-binding.test.ts) checks direct admission, DELETE, Stop and withdrawal through Fastify and PostgreSQL with controlled Kubernetes and OpenShell transports. The [Worker integration](../../tests/integration/postgres-worker-agent-revision-credential-sources.test.ts) models attachments to check PATCH, retry authorization and Proxy receipts. See [custody verification](token-service-static-custody.md#debugging-and-verification).

For retry failures, check the audit and `credential.resolution_failed` or `credential.delivery_failed` logs. They identify Namespace, Source, request and error code without credentials or backend errors.

## Related docs

- [Credential sources](../reference/credential-sources.md)
- [Managed static Sources](../reference/credential-sources/managed-static.md)
- [Credential custody](token-service-static-custody.md)

[Refresh flow history](https://github.com/openclaw/openclaw-enterprise/blob/2ed738ba4cb4c54802879a4c41ca98221f9716e8/docs/flows/credential-source-refresh.md) records the retired implementation.

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-02 05:32: Recheck selected Drivers after the final Template read. (authoring-run/14ce22b9-3e18-450c-916c-c4604ab75839 - bfaa8b7b8ed6b4e5e476acaf098b5d472ede4f67)

- 2026-12-02 01:05: Distinguish model, Plugin and direct Template checks. (authoring-run/7e490e9f-2294-4629-9a47-fb8e0f637349 - dc50b4378d0c7d4326fb0064a7e7dc4aef66afb6)

- 2026-12-02 01:03: Distinguish model Template approval from the OpenShell HEAD check for Plugin reads. (authoring-run/7a73c64c-33e4-4a1c-9a7f-66e264012154 - 838ec3f027c91a84615b33f7f358c2add3d2fec9)

- 2026-12-01 19:44: Check that the selected Template versions were current together. (authoring-run/2fb279e1-b5be-40fa-b186-7d6427699eea - d5c79f182af7c0433248562f00370c478e5df823)

- 2026-12-01 19:31: Check model Template versions. (authoring-run/c448e5dd-0e62-4da9-a453-19e3e8bf47b9 - b0c2443501edaa95cab35a2506ba73bd905c6b49)

- 2026-12-01 19:12: Distinguish Template admission from whole-Agent grants. (authoring-run/3bc4e7cf-4800-4f1d-8562-da2aa8c04d2b - 31fc7480fd7f7a6d378938f41959ef417135a58e)

- 2026-12-01 18:43: Clarify Plugin HEAD coverage and direct Source admission. (authoring-run/1260974e-b0f3-400d-90f0-83052b0db30f - 5ec377898f4d85f6e69f18cf2671a56e6f6e1371)

- 2026-12-01 18:34: Check HEAD on manual OAuth Plugin reads. (authoring-run/45787d12-90c0-4770-80a2-b6254774e5cd - c75fc2d18ec32c5bc1ffddf214fc1b615a56e1d4)

- 2026-12-01 13:30: Document direct Template-associated Source admission, normalized Configuration environment collision checks, Dedicated OpenClaw `OPENCLAW_WORKER_TOOL_DATA` placeholder forwarding, and the current Driver refusal boundary.

- 2026-11-30 23:35: Admit `static_bearer` Connection Template Sources for Dedicated Codex and Dedicated OpenClaw model authentication, pinning the approved Template version and narrowing to the exact inference request within the Installation ceiling. (authoring-run/2ae7ef4c-6245-41d1-846c-78ff86110d42 - bfe2cc4cac1ba1de94a471a0c24e1f47ef0247db)

- 2026-11-30 16:10: Link selected hosted plugin requests to their deployment flow. (authoring-run/9d8cdfc0-94ba-4b4e-b545-ae275cba9008 - a65a873c4208b6a452b9f58d51b219e920dc4bd7)

- 2026-11-30 11:27: Trace OpenShell policy retries after the Sandbox resource version changes. (authoring-run/57fc1a58-2a28-4131-a3b3-2374db4f4acf - c2fb1e773d579148c35fa33872ddd3dabaf69fd5)

- 2026-11-30 10:48: Enforce the Installation repository ceiling on GitHub App Source reuse, pre-issuance account checks, persistence, and renewal, with best-effort revocation for unexpected responses. (authoring-run/442b6e0b-81e7-48b2-ac05-b47b3df63af1 - 1b6c25d01cae7e029e33da9697894ee34fe3458e)

- 2026-11-26 09:03: Check serving readiness for an already-persisted Source version without rewriting the Provider. (authoring-run/b6362a0b-1ad4-4db1-9018-9dba014291fc - fdd646b4ab8a8c9ad44a10ecfe09f88acae35735)

- 2026-11-25 13:09: Trace Client continuity during GitHub Source persistence. (authoring-run/2f7e175f-ccea-4569-8017-cb40f1852076 - 1fdc956c0c6f8e9c2d94f22adf220cc4dec92d19)
- 2026-11-25 11:27: Trace Credential Client persistence and direct GitHub issuance before the Source save transaction. (authoring-run/4cdd2925-8687-45e2-8e5f-6bc296f9f54c - b29bb40f04d07fb306f87aa8c1c260bb2a6e1e19)
- 2026-11-25 06:13: Trace generic native static custody and binding-specific placeholder delivery. (authoring-run/8d6879f5-e9be-4828-a054-6fb620189dfb - 2ed738ba4cb4c54802879a4c41ca98221f9716e8)

- 2026-11-25 03:35: Trace Agent grants and model Source withdrawal in the Strands Box preview. (authoring-run/83fdae3f-2140-4db1-967e-5da6bd61d976 - 4f3d75d53b467001be8a590a231c8be3e0485ba4)

- 2026-11-24 15:22: Verify GitHub installation and mint by name. (authoring-run/2fff43ca-53a8-4cd9-a462-25f833fec902 - 83575ae57607ec1302aa119523df6e3b39a53c50)

- 2026-11-24 13:46: Trace static Source custody, direct Provider attachment, and retirement in the OpenShell development preview. (authoring-run/ee107727-89f5-45e8-b411-3dfb7b7aa9b5 - b3d10d91c1e7ae20dadcf22eb4b7e350df96b234)

- 2026-11-24 12:24: Trace PAT adoption and its failure boundary. (authoring-run/cb980faf-dd8e-4334-bc01-d795ff83eaeb - eefcbef7958ee233386b3172384d1777ebbb693d)
- 2026-11-24 10:41: Trace grant-only Codex login, native account delivery, renewal notification, and referenced Source refusal before revocation. (authoring-run/327102e0-6dec-42cc-b735-3c5cfe2874d3 - 219356409a900924f407bb247b6bc064710a218a)
- 2026-11-24 03:37: Clarify how TokenService creates a Source and how OAuth consent keeps its original Template version. (authoring-run/fce46218-b73c-4df8-94cb-dba64a455e23 - abdf66b8f3645433f29422b9783c24428f6f093c)

- 2026-11-24 10:09: Require selected Proxy retirement before OAuth custody removal in both the API and worker. (authoring-run/2f82fe10-6549-44c7-9e66-a75aca4b0406 - c3fe0bb531242c6e6b8fa22c28a1ffcdcdaef3cb)

- 2026-11-24 09:33: Document the existing Gateway and Proxy request and the recorded-owner lifecycle on the Source API. (authoring-run/fc29889e-e795-4b35-91dd-40a401edafe0 - 5fe2168a8d17bc7dee2d63a251093367da3ac446)

- 2026-11-24 09:12: Describe static Source retirement and OAuth disconnect alongside per-binding HTTP delivery. (authoring-run/460fd0ef-1bc5-4950-85de-bf351916de43 - 03091f9a99ec9cbc18e88f97c297e0e7c217054d)

- 2026-11-24 09:12: Describe managed MCP compilation from frozen bindings and its enforcement limits. (authoring-run/2270a9df-5f0f-4c15-b5e2-1f37520233e3 - 7bba27408a4ae30c1f7066b7d250b24ec0b36dd0)

- 2026-11-24 00:18: Describe per-binding delivery and Source-wide rotation and retirement. (authoring-run/71b868ab-4583-4018-8755-568a186c1c69 - 9ee73bafa34d54d0081e3fe1437c0f302ec1821f)

- 2026-11-23 16:40: Resolve admitted Sources through their selected TokenService after checking the frozen Source snapshot. (authoring-run/de26f92b-d7fd-42e6-a746-6a046aa3e0bf - f6c697e0d752b15132d5b4e9c1e8c06ccfec26cc)

- 2026-11-23 16:03: Narrow the broad network grant exception to the unique model grant. (authoring-run/9c98e573-cb4a-4060-a169-eccbce1e83cc - 5ce2820dff8456af43fe2444afae1ae63996ec31)

- 2026-11-23 15:59: Preserve the canonical single-model endpoint during serving recovery. (authoring-run/9c98e573-cb4a-4060-a169-eccbce1e83cc - af8cd7ac6bc79de5ebb104461f212ac3df6e250b)

- 2026-11-23 15:50: Describe staged Agent withdrawal, policy reduction, revocation receipts, and shared Provider retirement. (authoring-run/b7ff67de-4bf2-49de-9896-f5a97e79e49b - 82ab46ced89791f2283c64847c68c68bc54b1c02)

- 2026-11-23 15:48: Record native binding isolation, model authentication, and broad network grant refusals. (authoring-run/9c98e573-cb4a-4060-a169-eccbce1e83cc - 9d2d4df6ffdb04c76d4a1443f1f5aeaad00933d7)

- 2026-11-23 13:39: Describe native aggregate HTTP Plugin delivery and its admission proof boundary. (authoring-run/e1b79e98-189c-4036-9eec-f550acf642b9 - 44e86dc26055e434c3690e8601c66d52e6ef0968)

- 2026-11-23 13:30: Trace canonical static and OAuth Source creation through the selected TokenService and remove the separate association and saved connection. (authoring-run/447bea0a-5c7e-477e-9924-ad4cdb7ab35a - d00c725c9c752dee95ffb33bd0395fa5d49e6929)

- 2026-11-23 08:44: Trace Plugin selection of a Template-associated Source. (authoring-run/82130fc5-2b62-4e13-b10f-9521fbd7b536 - 5dcfdf664)

- 2026-11-23 08:04: Distinguish Template consent from the fixed built-in Codex OAuth preset. (authoring-run/cc0bf76f-7449-4eac-b151-d064ddc9580e - e4a24549373e8e111a15ec6da6b753eca4449646)

Earlier entries are preserved in [credential source lifecycle documentation history](credential-source-lifecycle/history.md).
