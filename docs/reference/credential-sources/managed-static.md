# Managed static credential sources

TokenService owns a managed static Source and its credential. OCC controls who may create, bind, update, or delete it. This example uses an OpenAI model; see [implementation status](../credential-sources.md#implementation-status) for provider coverage and work still in progress.

## Console

Open **Credentials**, select a Namespace, and select **Create Credential Source**. Choose **OpenAI API key**, **Codex PAT**, **Static credential**, or an approved Static Template; then enter the Source name and write-only value. Plain static includes no model preset or Template. Creation and usable Template discovery require Credential Source `create` in the Namespace. If Template discovery fails for another reason, built-in choices remain available; the API checks permission and TokenService support on submission. A `409` can occur after custody begins. Refresh the inventory; if the Source is absent, ask an operator to check the credential owner before retrying. For OAuth choices, see [connect an account](../connection-templates.md#connect-an-account).

In Create Agent, **Model credential** lists ready static model Sources with a matching preset and no Template association. The draft Credentials tab offers the same compatible Sources. Use the HTTP API or CLI to bind a Source associated with a Static Template for model authentication. Agent save checks exact Source `operate`; listing establishes only `read`. Console refuses unsupported configured OpenClaw destinations. For Codex, deployment checks the effective Harness destination. When using an OpenAI Source, if the Installation default differs, set the Harness destination override to Provider base URL `https://api.openai.com/v1` and Provider protocol **Responses**. A Codex PAT Source uses a fixed destination. When Console can read its public preset, it excludes the previous model provider override and disables new model provider overrides. If the Agent has an active revision, complete Stop before deploying a managed Source from the saved draft.

## Native model requests

### OpenAI API key

On first deploy, a Dedicated Agent with no saved grant for the destination uses
the preset’s exact requests if the Installation ceiling permits its stock executable.
OpenClaw uses `/usr/local/bin/node`. Codex requires exactly one qualified Codex binary.
For a custom OpenClaw runtime, save an exact grant for its actual executable.

For the static OpenAI API-key preset, the temporary transport exception covers
`POST api.openai.com:443/v1/responses`. Dedicated Codex with standalone web
search also permits the fixed executable to send `POST api.openai.com:443/v1/alpha/search`.
A matching plaintext request can receive the API key until native substitution
enforces HTTPS.

### Custom OpenAI-compatible endpoints

On OpenShell, a static Source enrolled with an approved Static Template can authenticate a Dedicated Codex or Dedicated OpenClaw Agent against a custom HTTPS
OpenAI-compatible endpoint whose base URL ends in `/v1`. The Template must be
Installation-wide or belong to the Agent's Namespace.

The endpoint host must be a DNS hostname. A Template can list a private IPv4
address, but OpenShell cannot compile a credential rule for an IP literal, so
deployment returns `409`. The [native transport limits](../credential-sources.md#implementation-status)
apply to Template-backed Sources. If the selected executable or one of its
descendants sends a matching plaintext request, the Proxy may inject the key
even on a custom port. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138)
proposes requiring TLS by default. The exception remains until OCE ships and
verifies that enforcement on credentialed routes.

At deployment, OCC appends `/responses` or `/chat/completions` to the configured
base path, depending on the protocol. For example, a Responses base URL ending in
`/api/v1` requires `POST /api/v1/responses`. OCC checks the exact request against
the current Template, narrows any matching wildcard to that request, records
`{ id, version }` on the revision's Source snapshot, and projects `OPENAI_API_KEY`
as a Bearer credential. The Installation `sandboxNetworkPolicyCeiling` must allow
that request for one unambiguous executable (one stock Codex binary,
`/usr/local/bin/node`, or one saved Agent network grant for a custom OpenClaw runtime).

- **Dedicated Codex** uses `openai-responses` on any approved HTTPS port, resolved
  from Installation `runtime.modelProvider` or deployment `harnessOverrides.modelProvider`.
  Standalone web search (`supportsStandaloneWebSearch: true`) is refused for
  Template-backed Sources.
- **Dedicated OpenClaw** uses `openai-responses` or `openai-completions` on HTTPS
  port 443, resolved from `models.providers.openai` in the Agent Configuration or
  overridden through deployment `harnessOverrides.modelProvider`.

### Codex PAT

The native Proxy has a temporary transport exception for manually enrolled and
ServiceAccount-issued Codex PATs. It can inject the PAT into a matching plaintext
HTTP request on port 443. Deployment requires the Installation ceiling to permit the following seven model and account requests on one stock Codex executable. A dedicated Agent with an enabled hosted plugin can additionally use its PAT on the [selected Plugin Driver requests](../drivers/codex-plugin.md#hosted-requests-with-a-managed-pat) under the same transport exception.

| Host              | Method | Path                                           |
| ----------------- | ------ | ---------------------------------------------- |
| `auth.openai.com` | GET    | `/api/accounts/v1/user-auth-credential/whoami` |
| `chatgpt.com`     | GET    | `/backend-api/codex/models`                    |
| `chatgpt.com`     | POST   | `/backend-api/codex/responses`                 |
| `chatgpt.com`     | GET    | `/backend-api/wham/accounts/check`             |
| `chatgpt.com`     | GET    | `/backend-api/wham/config/bundle`              |
| `chatgpt.com`     | GET    | `/backend-api/wham/settings/user`              |
| `chatgpt.com`     | GET    | `/backend-api/wham/usage`                      |

OpenShell also matches `HEAD` on the fixed `GET` routes above. Hosted plugin reads explicitly deny `HEAD`.

Remove the exception once OpenShell enforces HTTPS during substitution and a
native test verifies that a matching plaintext request cannot receive the PAT.
OpenShell already [reports the transport scheme to middleware](https://github.com/ai-openshell/openshell/pull/4397).

## Register a source

In a ready Namespace, send `POST /namespaces/:namespaceId/credential-sources` with `credential_source:create`:

```json
{
  "name": "Model access",
  "type": "static",
  "config": { "provider_preset": "openai" },
  "secret": "<credential>"
}
```

To associate a Source with a Connection Template, supply `connectionTemplateId` in the POST. OCC checks create authority and requires a ready Namespace, then accepts a Static Template available Installation-wide or in that Namespace. A malformed ID or unsupported version field returns `400`; an unavailable or foreign Template returns `404`; a different mode returns `409`. OCC rejects an invalid selection before TokenService takes custody.

Before you enroll a model key, check who can edit the Template. An Installation
administrator can approve a new destination for that key. An authorized deployer
can then select it on the next deployment without asking you to enroll the key
again. Removing a destination leaves existing Agent revisions unchanged. To
revoke access,
[withdraw the Source](withdrawal.md) or stop the Agent.

Omit `connectionTemplateId` for a Source that uses a Harness provider preset, as in the example above. A Template-associated Source cannot also use `config.provider_preset`; POST or PATCH returns `409` before changing custody or configuration.

`secret` is write-only and accepts one nonempty credential. Its field name does not grant destination authority. A static Source authorizes a model destination through either `config.provider_preset` or an associated Static Template; without either, the Source cannot authorize a model destination. The response contains sanitized Source metadata. OCC does not store a Namespace Secret reference or return the credential.

If the private-store write cannot be confirmed, registration can fail while leaving orphaned material. A failure after TokenService commits can leave a Source without its creator IAM grant. See the [OCC custody flow](../../flows/token-service-static-custody.md) for failure handling.

### Preview OpenShell custody

A development Installation can select `drivers.token_service: { id: openshell, configuration: {} }` and add `token_service: openshell` to the selected OpenShell Backend's `drivers`. Use the bundled Kubernetes Compute and OpenShell Sandbox and Credential Proxy. Configure one fixed HTTPS Gateway endpoint with authenticated management access. Direct Provider attachment uses that management connection. Keep the management and operator credentials outside tenant workloads.

Use a Gateway that keeps its Provider records and credentials in its own database. OCC requires an active built-in `default` Workspace UUID and exactly one advertised credential driver: `openshell-driver-db-credstore` of type `openshell/openshell-driver-db-credstore`. TokenService rechecks the store identity before Workspace operations. The management identity must be able to read Gateway info and the default Workspace. PostgreSQL stores each Source's private Workspace and Provider IDs. TokenService stores the credential in that Provider, which Proxy attaches directly.

The preview accepts static credentials, including Sources without a model preset, `openai` API keys, and `codex-pat` credentials. OAuth and GitHub App Sources are unavailable. Custody uses one Provider per Source, independent of the consumer's environment. Every request must use the Provider’s approved `Authorization` header. The client chooses the prefix. The Sandbox maps the Provider's native placeholder to the binding's environment at launch. One Sandbox cannot bind the same native Source more than once because OpenShell cannot issue distinct placeholders for those bindings. An earlier preview profile cannot be used or updated, but it can be withdrawn and its Source deleted.

The preview supports [Namespace OAuth Client administration](../connection-templates.md#register-a-client).
It cannot renew OAuth grants. OCC therefore omits these Clients from the consent
picker and refuses direct consent requests before starting authorization.

Configure the Backend's separate `operatorTls` identity for Client registration.
Enable Workspace Secrets, operator authentication and Secret reveal on the Gateway
(`--enable-workspace-secrets true --enable-operator-auth true --enable-secret-reveal true`).
For confidential Clients, use a ready Namespace with a generated placement.
Never recreate or reuse a managed Workspace name. A pending write can outlive the
original Workspace.

Give OCC exclusive control of the Workspace. Leave its member list empty. Do
not add OCC itself as a member. Before accessing a Client Secret, TokenService checks
[`ListWorkspaceMembers`](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/grpc/workspace.rs#L616-L657)
and refuses the operation if it finds any explicit Workspace User or Workspace
Admin. That check cannot prevent someone from adding a member later.

Use a dedicated Platform Admin identity for management.
[Platform Admins and authenticated operators](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-server/src/auth/workspace_authz.rs#L125-L205)
can administer the Workspace without a membership record. Restrict both forms
of access separately. If the Gateway’s admin role is empty, it treats every
authenticated user as a Platform Admin for Workspace access.

A confidential Client uses one Workspace Secret of up to 8,192 UTF-8 bytes.
Supply up to 16 exact HTTPS token URLs, each at most 2,048 UTF-8 bytes. Use
canonical URLs without a query. Rotation preserves the original Secret and
its destinations. If registration fails, the Worker checks the original
Workspace and records the observed Secret ID before deleting an orphan.
A missing result can still indicate a write in progress. Follow
[registration recovery](../connection-templates.md#recover-an-interrupted-client-registration).
Never delete a replacement based on its name alone.

Console and hosted Apps discovery need to resolve a PAT outside the Sandbox. Configure separate operator mTLS before using those paths; native Agent attachment does not require credential export.

Static Source credentials must not exceed 8,192 UTF-8 bytes and must not contain NUL, CR, or LF characters. TokenService rejects an invalid credential before creating or changing Gateway resources. Provider RPCs still select by name. If an administrator deletes and recreates a Workspace, Provider, or Profile between verification and mutation, the Gateway can act on the replacement. Keep this preview in disposable development state. [OpenShell #5931](https://github.com/ai-openshell/openshell/issues/5931)

At `5c41b32aa`, a live Dedicated OpenClaw Agent completed an OpenAI model turn; the run observed a synthetic replacement, confirmed withdrawal, and deleted the Source. Live Codex PAT authentication and Plugin execution with OpenShell custody remain unverified. [Verification record](https://github.com/openclaw/openclaw-enterprise/pull/7349)

## Deploy an Agent with the source

Use a development Installation with the same TokenService that enrolled the Source. For OpenShell custody, keep the [preview selections](#preview-openshell-custody) above. For OCC custody, use OCC TokenService and an OpenShell Sandbox registration that exposes `credential_proxy_delivery`. Omit the legacy `drivers.credential_proxy` selection, which causes the policy PUT below to return `409`. This example uses one model Source and no Repository credentials. OpenShell custody accepts distinct static Sources but not GitHub App Sources, and one Sandbox can bind each native Source only once. OCC custody also supports eligible Git and OAuth Plugin bindings. See [current support](../credential-sources.md#implementation-status) and [supported Driver selections](../drivers/selection.md#supported-selections).

This example covers dedicated OpenClaw. Codex requires a separate Configuration; see [implementation status](../credential-sources.md#implementation-status) for coverage.

1. Send `POST /namespaces/:namespaceId/configurations` to create a same-Namespace [Agent Configuration](../configuration.md#create-read-update-and-delete). Use a model your account can access and replace the illustrative limits and costs with its actual catalog metadata:

   ```json
   {
     "kind": "agent",
     "values": {
       "agents": {
         "defaults": {
           "model": { "primary": "openai/example-model" },
           "models": {
             "openai/example-model": { "agentRuntime": { "id": "openclaw" } }
           }
         }
       },
       "models": {
         "providers": {
           "openai": {
             "api": "openai-responses",
             "baseUrl": "https://api.openai.com/v1",
             "models": [
               {
                 "id": "example-model",
                 "contextWindow": 128000,
                 "maxTokens": 8192,
                 "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
               }
             ]
           }
         }
       }
     }
   }
   ```

   The response returns the Configuration ID for the next step.

2. [Create the Agent](../agents.md#supported-operations) with `POST /namespaces/:namespaceId/agents`, using that Configuration and dedicated execution. The current API requires the Source in both fields; [the intended flow](../credential-sources.md#intended-credential-flow) selects it once:

   ```json
   {
     "name": "example-agent",
     "configurationId": "cfg_...",
     "executionMode": "dedicated",
     "credentialSources": [{ "sourceId": "cs_..." }],
     "harnessAuth": { "method": "credential_source", "sourceId": "cs_..." }
   }
   ```

3. The deploying caller needs `agent:deploy` and `credential_source:operate` on the Source. With OCC-managed transactional Native IAM, deployment creates a missing exact Agent service-principal grant when the caller can operate the Source. Otherwise, grant the Agent service principal `credential_source:operate` before deployment.
4. If the OpenClaw runtime uses a different executable, save the Agent's Sandbox networking policy. Enabling editing requires Installation and Agent `administer`; reading requires Agent and SandboxPolicy `read`; saving requires Agent `manage_policy` and SandboxPolicy `update`. See [policy authority](../sandbox-policies.md#authority-and-admission). Send `PATCH /namespaces/:namespaceId/agents/:agentId/sandbox-policy/networking/editing` with `{ "enabled": true }`. Send `GET /namespaces/:namespaceId/agents/:agentId/sandbox-policy/networking` and use `data.policy.version` as `expectedVersion` in `PUT /namespaces/:namespaceId/agents/:agentId/sandbox-policy/networking`. For example, if the current version is `1`:

   ```json
   {
     "expectedVersion": 1,
     "additions": [
       {
         "id": "model-egress",
         "binary": "<actual runtime executable>",
         "host": "api.openai.com",
         "ports": [{ "from": 443, "to": 443 }]
       }
     ]
   }
   ```

   Replace the executable placeholder with the actual runtime executable allowed by the Installation network ceiling. OCC requires one matching grant and derives the `POST /v1/responses` injection rule from the model provider and Source authority.

5. Send `POST /namespaces/:namespaceId/agents/:agentId/deploy`. OCC checks the Source and policy before queuing deployment. Compute waits for applied network policy and credential delivery, and Worker checks Source authorization again before activation.

The [implementation status](../credential-sources.md#implementation-status) lists gaps in guided creation, provider coverage, replacement, recovery, withdrawal, and enforcement qualification. The [lifecycle flow](../../flows/credential-source-lifecycle.md) explains the current implementation.

## Read and list sources

Exact GET requires `credential_source:read`; list requires Namespace `read` and filters each Source by exact `read`. Responses do not resolve credentials or expose the TokenService instance or Driver ID. GET and list read the catalog and remain available when TokenService is unavailable. POST, PATCH, GET, and list return `connectionTemplateId` when a static association exists. They do not return a Template version. Updating the Template preserves the Source association; PATCH cannot change the associated ID. Plugin and model admission check the Template's current version; see [implementation status](../credential-sources.md#implementation-status) for slot and delivery limits.

## Update a source

Send `PATCH /namespaces/:namespaceId/credential-sources/:credentialSourceId` with `credential_source:update`. Supply `secret`, `config`, or both. Omitting `config` preserves the provider preset. Use `config: {}` to remove it. Changing or removing the preset requires an unbound Source and a separate request from credential or lifecycle changes. Combining those changes returns `409 RESOURCE_CONFLICT` before credential custody changes. You can replace a credential while an active Agent revision uses the Source.

For OCC custody, TokenService commits the replacement and notifies the Credential Proxy. The Proxy updates existing delivery Providers. OpenShell Credential Proxy delivery requires a single-line credential without NUL, CR, or LF characters. If delivery fails, PATCH returns `503 DEPENDENCY_UNAVAILABLE` and the replacement stays in custody while existing delivery copies keep their previous value. For a transient delivery failure, use [manual credential delivery retry](../credential-sources.md#retry-credential-delivery) to deliver it without resending the secret. If the Proxy refused the replacement because of the OpenShell single-line format requirement, retry will keep failing; send `PATCH` with a corrected single-line secret instead.

For OpenShell custody, TokenService updates the Source's Workspace Provider. OpenShell propagates the change to attached Sandboxes. A successful manual push confirms that OCC can read the Provider metadata. Verify delivery by checking the running Sandbox. See the [Source update flow](../../flows/credential-source-lifecycle.md#deliver-source-updates).

## Delete a source

DELETE requires `credential_source:delete` and returns `409` while blocking references remain. OCC marks the Source `deleting`. With OCC custody and the OpenShell Credential Proxy, the Proxy retires its delivery Provider and profile before TokenService removes the credential. If Proxy retirement fails, DELETE returns `503` and retains the Source and credential for retry. With OpenShell custody, TokenService deletes the Source's own Workspace Provider and profile.

Success returns `204` after Source removal and completion audit. An uncertain removal can leave the Source in `deleting` for retry. If removal succeeds but the completion audit fails, the Source remains gone. A retry returns `403` or `404` depending on the caller's remaining authority.

If an Installation restarts without the Proxy selected, deletion follows the no-Proxy path. A previously retained Provider copy can remain after Source deletion.
