# Managed static credential sources

TokenService owns a managed static Source and its credential. OCC controls who may create, bind, update, or delete it. This example uses an OpenAI model; see [implementation status](../credential-sources.md#implementation-status) for provider coverage and work still in progress.

OCC TokenService stores credentials through the selected [Secret Driver](../drivers/secret.md). Kubernetes and [Vault KV v2](../drivers/vault-private-store.md) use the same Source APIs, permissions, and delivery paths.

## Console

Open **Credentials**, select a Namespace, and select **Create Credential Source**. Choose **OpenAI API key**, **Codex PAT**, **Static credential**, or an approved Static Template; then enter the Source name and write-only value. Plain static includes no model preset or Template. Creation and usable Template discovery require Credential Source `create` in the Namespace. If Template discovery fails for another reason, built-in choices remain available; the API checks permission and TokenService support on submission. A `409` can occur after custody begins. Refresh the inventory; if the Source is absent, ask an operator to check the credential owner before retrying. For OAuth choices, see [connect an account](../connection-templates.md#connect-an-account).

In **Create Agent** and the draft **Credentials** tab, **Model credential** lists readable, ready Sources compatible with the selected Harness and delivery profile. Direct API keys use static Sources without a Template. Trusted-interceptor API keys use plain static Sources without a model preset or Template. Managed Proxy uses the supported model presets, and Embedded can also use a Static Template Source where enabled. Agent save checks `operate` on the exact Source. A readable listing does not grant use. See [Create and deploy](../console/create-and-deploy.md) for selection and enrollment.

For startup delivery, API keys use the Installation-configured provider destination; a Codex PAT keeps its fixed destination. Embedded OpenClaw uses its saved Configuration. These placements do not support a Harness model provider override. Save a new Source selection on the draft and deploy a new version to apply it. For managed Proxy, a compatible API-key Source can use a Harness provider override. Codex PAT and built-in OAuth Sources retain their fixed destination; Console disables an incompatible override when it can read the Source metadata. Complete Stop before deploying a replacement managed Source for an active revision.

## Native model requests

Review the [Credential Proxy limits](../drivers/credential-proxy.md#limits)
before deployment. OpenShell can inject a credential on a matching plaintext
HTTP request, even on port 443.

### GitHub repository token

An OCC TokenService Source with `config.provider_preset: github` holds a GitHub
fine-grained personal access token for native Git on OpenShell. Set
`config.repositories` to a comma-separated list such as
`acme/docs:read,acme/site:write`. Use full lowercase names without a `.git`
suffix. The list has a 2,048-character limit and accepts up to 32 distinct
repositories. Submit one string as the write-only `secret` field. Check the
token's actual GitHub permissions before enrollment and replacement.

The preset is fixed for the life of the Source. Enrollment grants no access.
Follow the [configured Git procedure](../../guides/repository-credentials/repository-token.md)
to register the Source and deploy the Agent.

### OpenAI API key

On OpenShell and [managed stock Box](../drivers/strands-box.md#use-a-managed-openai-source),
the preset approves exact model requests for every process in the Sandbox.
No saved network grant or Installation ceiling entry is required.
OCC [restricts the protected port](../sandbox-policies.md#managed-requests)
in the compiled policy. The saved addition stays unchanged. Remove a wildcard
addition that covers the protected host and port before deploying.

The static OpenAI API-key preset permits
`POST api.openai.com:443/v1/responses`. On OpenShell, Dedicated Codex with standalone
web search also permits `POST api.openai.com:443/v1/alpha/search`.

### Custom OpenAI-compatible endpoints

On OpenShell, a static Source with an approved Static Template can authenticate
a Dedicated Codex or Dedicated OpenClaw Agent at a custom OpenAI-compatible
HTTPS endpoint. The Template must be Installation-wide or belong to the
Agent's Namespace.

Use a DNS name or private IPv4 address in dotted decimal form (RFC 1918).
Both Harnesses use the HTTPS port in the URL or 443 if you omit it. The
Static Template must approve that host and port. The [cluster exclusions](../drivers/kubernetes-compute/configuration.md#network)
still apply, including to an exact name that resolves to a protected Service IP.
See [private endpoint checks](../../guides/operate/model-verification.md#check-a-private-endpoint-on-openshell).

OpenShell can also inject the key on a matching plaintext request to a
custom port. The HTTPS setting selects the model client’s transport. It does
not constrain other Sandbox processes.

At deployment, OCC appends `/responses` or `/chat/completions` to the configured
base path, depending on the protocol. For example, a Responses base URL ending in
`/api/v1` requires `POST /api/v1/responses`. OCC checks the exact request against
the current Template, narrows any matching wildcard to that request, records
`{ id, version }` on the revision's Source snapshot, and projects `OPENAI_API_KEY`
as a Bearer credential. The Template approves the request; the Installation
`sandboxNetworkPolicyCeiling` does not gate it. Every process in the Sandbox can use it.

For a [saved Model Provider](../drivers/kubernetes-compute/model-provider.md#saved-model-providers),
OCC takes the route from the provider and checks that the Source uses its exact Template.
Without a saved provider, the Harness selects the endpoint as follows.

- **Dedicated Codex** uses `openai-responses`, resolved
  from Installation `runtime.modelProvider` or deployment `harnessOverrides.modelProvider`.
  Standalone web search (`supportsStandaloneWebSearch: true`) is refused for
  Template-backed Sources.
- **Dedicated OpenClaw** uses `openai-responses` or `openai-completions`, resolved from `models.providers.openai` in the Agent Configuration or
  overridden through deployment `harnessOverrides.modelProvider`.

### Codex PAT

The manually enrolled and ServiceAccount-issued PAT profiles define seven
model and account requests for every Sandbox process. The Installation ceiling
does not restrict them. An enabled hosted plugin adds
[selected requests](../drivers/codex-plugin.md#hosted-plugin-requests).
The same [plaintext risk](../drivers/credential-proxy.md#limits) applies to each request.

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

OpenShell [reports the transport scheme to middleware](https://github.com/ai-openshell/openshell/pull/4397). This alone cannot enforce HTTPS at substitution.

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

Supply one nonempty credential in `secret`. OCC returns Source metadata and
creates no Namespace Secret. For managed Credential Proxy delivery, a provider
preset or an approved Static Template defines the model requests. The value
alone authorizes no destination.

[Direct startup](../harness-execution.md#harness-authentication) can use a plain
static Source. It requires development mode because Agent tools can read the
key. Check the model endpoint before deployment.

If the private-store write cannot be confirmed, registration can fail while leaving orphaned material. A failure after TokenService commits can leave a Source without its creator IAM grant. See the [OCC custody flow](../../flows/token-service-static-custody.md) for failure handling.

<a id="preview-openshell-custody"></a>

### Use OpenShell custody

For Gateway configuration, size limits and supported credentials, see the
[OpenShell custody guide](openshell.md).

## Deploy an Agent with the source

Use the TokenService that enrolled the Source. This example uses an OpenShell
Sandbox and an [explicit Credential Proxy selection](../drivers/selection.md#select-a-credential-proxy).
For OpenShell custody, follow the [Installation setup](openshell.md#configure-the-installation).
See [current support](../credential-sources.md#implementation-status) for delivery limits.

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
4. Send `POST /namespaces/:namespaceId/agents/:agentId/deploy`. OCC checks the Source and policy before queuing deployment. Compute waits for applied network policy and credential delivery, and Worker checks Source authorization again before activation.

The [implementation status](../credential-sources.md#implementation-status) lists gaps in guided creation, provider coverage, replacement, recovery, withdrawal, and enforcement qualification. The [lifecycle flow](../../flows/credential-source-lifecycle.md) explains the current implementation.

## Read and list sources

Exact GET requires `credential_source:read`; list requires Namespace `read` and filters each Source by exact `read`. Responses do not resolve credentials or expose the TokenService instance or Driver ID. GET and list read the catalog and remain available when TokenService is unavailable. POST, PATCH, GET, and list return `connectionTemplateId` when a static association exists. They do not return a Template version. Updating the Template preserves the Source association; PATCH cannot change the associated ID. Plugin and model admission check the Template's current version; see [implementation status](../credential-sources.md#implementation-status) for slot and delivery limits.

## Update a source

Send `PATCH /namespaces/:namespaceId/credential-sources/:credentialSourceId` with `credential_source:update`. Supply `secret`, `config`, or both. Omitting `config` preserves the provider preset. Use `config: {}` to remove it. Changing or removing the preset requires an unbound Source and a separate request from credential or lifecycle changes. Combining those changes returns `409 RESOURCE_CONFLICT` before credential custody changes.

**Stock Strands Box** takes a snapshot of the static model key at startup.
Stop the Agent and verify retirement before updating the Source. Then
deploy a new revision under the same registration. See
[managed model key replacement](../../guides/deploy/credential-lifecycle.md#replace-an-occ-tokenservice-managed-model-key).

**OpenShell with OCC custody** can update delivery copies while an Agent runs.
TokenService commits the replacement before notifying Credential Proxy.
The Provider can report `READY` before the Sandbox records the new environment.
The Proxy waits for agreement only while the target and its admission still
match the snapshot from before the write. It rechecks the same receipt and
Sandbox within the request without resending the key.
If delivery fails after commit, PATCH returns `503 DEPENDENCY_UNAVAILABLE`.
The replacement stays in custody. Some copies may already have it.
For a transient failure, correct the cause and
[retry delivery](../credential-sources.md#retry-credential-delivery) without
resending the secret. OpenShell requires a single line without NUL, CR or LF.
For an invalid value, send a corrected secret with PATCH.

For OpenShell custody, TokenService updates the Source's Workspace Provider. OpenShell propagates the change to attached Sandboxes. A successful manual push confirms that OCC can read the Provider metadata. Verify delivery by checking the running Sandbox. See the [Source update flow](../../flows/credential-source-lifecycle.md#deliver-source-updates).

## Delete a source

DELETE requires `credential_source:delete` and returns `409` while blocking references remain. OCC marks the Source `deleting`. With OCC custody and the OpenShell Credential Proxy, the Proxy retires its delivery Provider and profile before TokenService removes the credential. If Proxy retirement fails, DELETE returns `503` and retains the Source and credential for retry. With OpenShell custody, TokenService deletes the Source's own Workspace Provider and profile.

Success returns `204` after Source removal and completion audit. An uncertain removal can leave the Source in `deleting` for retry. If removal succeeds but the completion audit fails, the Source remains gone. A retry returns `403` or `404` depending on the caller's remaining authority.

If an Installation restarts without the Proxy selected, deletion follows the no-Proxy path. A previously retained Provider copy can remain after Source deletion.
