---
status: Proposed
implementation_status: Implemented
author: stevenlee-oai
---

# Use Credential Sources instead of Namespace Secrets

**RFC-20261126-credential-source-consolidation** · Created 2026-11-26 · Depends on [Gateway startup credentials](20261125-gateway-startup-credentials.md).

The [implementation plan](../plans/20261126-credential-source-consolidation.md#public-secret-retirement)
records the removal of public Namespace Secrets and the remaining runtime checks.
The [storage amendment](20261203-secret-driver-storage.md) changes the Driver
interface proposed below. The [Installation setting](../../docs/reference/settings.md#allow-agent-tools-to-read-credentials-in-a-test-installation)
governs delivery when Agent code can read the credential.

## Decision

OCC currently exposes Secret Driver storage as a top-level Namespace Secret resource alongside Credential Sources. Operators must choose between two ways to create, authorize, bind, and retire credentials. Direct Secret bindings also require consumers to implement a separate path outside the TokenService Source lifecycle.

Move Secret Driver out of the top-level credential resource model:

- **Operators manage Credential Sources** for credentials selected by Agents or authorized service operations.
- **Administrators manage Credential Clients** for OAuth client secrets and GitHub App signing keys used to issue or renew Source credentials.
- **OCC TokenService uses Secret Driver privately** to store Source and Client material. Secret Driver remains an Installation-selected Driver, but no longer exposes a separate user-managed Secret resource. Other TokenService implementations own their storage.

**Breaking change:** After consumers switch, discard pre-1.0 Namespace Secrets and their values. Users must recreate credentials as Sources and update their bindings. No automatic import or compatibility path is planned.

**Tradeoff:** Gateway startup delivery creates a usable copy outside Credential Proxy restrictions. Gateway Pod namespace workload managers can mount that copy, and rotation takes effect on managed redeploy. Revocation blocks later managed starts but does not erase a running Gateway's environment.

## Public resources and private storage

- **Public Namespace Secret, pending removal:** A top-level OCC resource with its own ID, IAM, and CRUD API. Reads return metadata only.
- **Private Secret, retained:** Storage used by OCC TokenService. Users manage its Source or Client, not a separate Secret resource.
- **Delivery copies, retained:** Compute owns workload copies; Credential Proxy owns its delivery copies. An OpenShell-owned Source can use its authoritative Provider directly instead of a copy.
- **Platform secrets, retained:** Operators provision database, OCC signing, and TLS credentials separately. Kubernetes Deployments keep references to those Secrets across Pod restarts.

Public and private Secrets can both use Kubernetes Secrets as their physical storage. Delivery copies may be shared or remain until cleanup succeeds.

## Consumers and recipients

| Current use                                                             | Replacement                                                                           | Recipient                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Slack bot/app, signing, user, relay credentials; other Gateway bindings | Explicit ready static Source in `Configuration.secretBindings`                        | Gateway where the Channel or setting is supported |
| Slack preflight, directory, saved-ID hydration, Plugin approver lookup  | Authorized Source selected for the Channel operation                                  | OCC / Channel Driver                              |
| Model authentication and guided provisioning                            | One model Source binding across supported providers and modes                         | Paired Credential Proxy or embedded Gateway       |
| Upstream channel proxy Basic authorization value                        | Ready static Source selected per Agent                                                | Envoy's proxy credential slot                     |
| Legacy Secret-backed issuer inputs                                      | Complete [approved legacy Sender retirement](20261124-credential-design-1-0/index.md) | Retired                                           |

Dedicated OpenAI credentials and Codex PATs already support Sources. Remaining model paths must use that same selection and authorization interface; provider-specific routes and headers belong to model and Proxy admission. Existing Plugin OAuth and repository delivery already use Sources.

## Authorization and delivery

For every selection, OCC checks the caller's exact `credential_source:operate` and target-operation permissions. Require Source and target to share a Namespace; check Source readiness, type, owner instance, and recipient. Deployment also requires the Agent's delegated Source grant. During deployment, Worker rechecks its work claim, both principals' grants, and owner identity across asynchronous resolution. Configuration and revisions persist references, never credential values.

### Gateway example

1. Alice binds a ready static Source to a Gateway environment variable. Explicit reuse is allowed; no Gateway-specific Source profile or field allowlist is required.
2. Compute asks Worker to resolve the bound values. Worker authorizes and reads them through the selected TokenService, then returns them to Compute in memory.
3. Kubernetes Compute stages one Secret per Agent revision. Before every managed start or retry, Compute calls Worker's authorization callback, including when reusing a staged copy. Only the Gateway container references the Secret and receives its values. The dedicated Harness receives no Gateway credential or Kubernetes Secret-read permission.
4. A replacement Pod for the same revision reuses the Secret. On Stop, retirement, or candidate abandonment, Compute waits for that revision's Gateway Pods to stop, then deletes the copy.

### OpenShell-owned Gateway credentials

Both TokenService drivers already implement `resolveCredential`. OCC checks
the explicit binding, Source type, owner and permissions for either driver.
For an OpenShell-owned static Source, the API can read the token for Slack
validation and directory lookup. The Worker can read it for Gateway startup.
The Provider remains the authoritative store.

Use one OCC operator certificate for the API and Worker. When an operator sets
`backend.openshell.operatorSecretName`, Helm mounts that Secret in both
processes. **On upgrade, this gives the Worker the same cross-Workspace
operator access as the API.** Rotate the shared key together. OpenShell sees
one identity. Keep the management certificate separate.

Use the Backend's `operatorTls` connection for `GetProviderCredentials`.
Leave Workspace Secret reveal disabled unless another feature requires it.
Without operator access, keep native Sandbox attachment available and refuse
export. Also refuse the read if the Provider identity changes. Only the bound
value reaches the Gateway. Namespace workload managers can access the
revision copy. See the [qualification plan](../plans/20261126-credential-source-consolidation.md#qualify-openshell-owned-gateway-credentials).

### Embedded OpenClaw delivery

Use embedded OpenClaw only for testing. Its Gateway runs the Harness and tools
in the same Pod. Any of them can read the model key and other startup values.
A Connection Template or Proxy rule cannot restrict how they use a copied key.

For this mode, let operators select a static model Source in `harnessAuth`
and bind other static Gateway values in Configuration. Before creating a
revision or queuing deployment, OCC checks the exact grants, owner and type
for each delivered Source. Refuse renewable credentials such as OAuth and
GitHub App installation tokens. A startup copy cannot follow their renewal.

Worker and Compute use the same revision Secret as other Gateway bindings.
Keep the provider's existing input and endpoint. A managed redeploy picks
up a changed value. Channel and Plugin placement rules still apply.

### Other consumers

- **Slack validation:** Channel Driver uses authorized values transiently. Bot validation calls Slack `auth.test`; directory requests use the bot token. App-token validation checks its role locally without opening a socket. Preserve named accounts and HTTP mode.
- **Dedicated models:** Keep model delivery separate from Gateway startup. For paired Sandbox deployments, Credential Proxy enforces the admitted destination and injects the credential.
- **Guided provisioning:** A Preset can supply a fixed model Source. OCC checks the caller's exact access and the approved model policy again before resumed work creates resources.

### Per-Agent Channel proxy accounts

Two Agents can use the same approved proxy URL with different Basic credentials.
The operator chooses which endpoints and destinations the Installation permits.
The Agent editor can select a ready static Source in the Agent's Namespace.
A credential grants no additional network access. Unauthenticated proxies
still work without a Source.

1. OCC checks the caller's exact Source permission. Deployment requires
   `operate` for both the deployer and Agent. The revision pins the Source ID,
   TokenService instance and approved route.
2. The Worker checks those grants and the current owner before and after
   `resolveCredential`. Both OCC and OpenShell can supply the value. OpenShell
   uses the [existing operator connection](#openshell-owned-gateway-credentials).
3. Compute validates the Basic value and stages it only in Envoy's credential
   slot. Workload managers in the OCC release namespace can access this copy.
   The binding gives neither Gateway nor Harness the value. If access, owner
   or routing checks fail, refuse delivery. Never fall back to a direct connection.

Managed redeploy picks up a replacement. Recheck access before reuse and
managed Gateway launch. Withdrawal blocks new delivery. If a copy is in use,
withdrawal waits for Stop or retirement to drain the route and clear the slot.
Without a staged route there is no proxy copy to retire. A failed candidate
must release its slot.

## Interface changes

### APIs

- Channel directory: `secretId` → `sourceId`; Namespace scope remains server-owned.
- Upstream proxy: Replace `networkProxy.credentialSecretId` with `credentialSourceId`. Recreate existing credentials as Sources. Do not translate Secret IDs or grants.
- Switch schemas, handlers, permission advice, Console callers, and generated API together.
- At the removal gate, delete Secret Harness auth, Secret Configuration bindings, legacy issuer `secrets` inputs, the five Secret CRUD operations, and Secret permission endpoints. Give device-authorization sessions their own identifier schema before deleting `SecretId`.

### IAM

Use Source IAM and existing target permissions. Remove the public Secret IAM catalog and bindings after consumer replacement.

### Database entities

1. Replace Secret references in Preset, provisioning, deployment, repair, deletion, and Namespace teardown code. Existing configurations require new Source bindings; do not convert stored Secrets, grants, revisions, or queued work.
2. Discard only the old public material through each record's original owning Driver, using exact backend identity and ownership checks. Keep the record and Driver methods, and block schema removal, until deletion is confirmed. Retry failed or uncertain cleanup.
3. Remove dependent foreign keys, Secret columns, `credential_source_secrets`, `occ.secrets`, and obsolete validators. Preserve Source deletion and withdrawal protections and all Source, Client, platform, and delivery material outside the approved discard.

### Driver contracts

- **Channel:** Change `ChannelCredentialReader` from a Secret Driver callback to transient TokenService Source use. Recheck target, Source, and owner around provider I/O, outside the write transaction.
- **Compute:** Use Gateway startup delivery for explicit bindings and the embedded static model key. For an authenticated proxy, the Worker supplies `networkProxyCredential.authorize(signal)` and `resolve(signal)` in the revision context. Compute calls the first before reuse and the second for the value and version when filling the slot. This replaces the Namespace Secret reference. Remove `secretEnvironment` after its callers have replacements.
- **Secret:** The [original proposal](https://github.com/openclaw/openclaw-enterprise/pull/7456) retained `SecretDriver.privateSecrets`. The [storage amendment](https://github.com/openclaw/openclaw-enterprise/pull/7939) proposes one top-level interface. Keep the public methods until their callers switch and cleanup succeeds.

## Delivery order

1. Complete Gateway Source delivery while preserving the current Slack Namespace Secret path.
2. Switch Slack validation, bindings, directory APIs, Console callers, and generated contracts together. Qualify actual Gateway Slack startup before claiming support.
3. Complete remaining model and upstream proxy replacements, then remove public Secrets after no supported runtime caller depends on them.

## Simplifications

Hiding the Secret page while retaining its API would still leave duplicate credential IAM, bindings, and lifecycle code.

## Acceptance Criteria

- **Authorization:** Admission denial creates no revision or unauthorized provider request. A later Worker denial discards resolved values, stops delivery, and cleans an abandoned revision copy.
- **Real callers:** Register regular Agent workflow integration for PostgreSQL Worker/Compute, Gateway Slack startup, model Proxy admission, authenticated channel egress, repair, and Namespace teardown.
- **Lifecycle:** Verify redeploy, revocation, Stop, retirement, abandonment, and Pod-before-Secret cleanup. Distinguish fixtures or process-environment proof from native provider use; live Slack messages require separate authorization.
- **Embedded model:** Refuse renewable material before creating work. Verify a static key reaches the intended model input and a new revision picks up its replacement. A native model turn is required to prove provider use.
- **Removal:** Verify no supported caller or new work uses public Secret CRUD, references, IAM, or persistence. A backend identity mismatch prevents deletion; uncertain cleanup retains the record and blocks schema removal. Private Source/Client custody and Compute copies remain intact.
