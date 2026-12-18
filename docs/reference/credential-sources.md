# Credential sources

TokenService maintains each Namespace’s Sources for static credentials, OAuth
grants, Google workload identity and GitHub installation tokens. A Source can reference a Connection
Template. For applications with a registered Client, the Source references
that Client for renewal. The Client’s private credential stays out of Agents.

The Source API controls access and returns metadata. Credential-free reads
use Sandbox network access. The
[protected metadata Source](credential-sources/protected-repository-metadata.md)
is retired.

[Runtime Secret placement](drivers/kubernetes-compute/storage-and-credentials.md#runtime-credentials)
covers Channel and Gateway Secret delivery. [Configuration secret bindings](configuration/secrets.md#secret-bindings) can also deliver a ready static Source to a dedicated Kubernetes Gateway independently of any Proxy binding. Use OCC TokenService or [OpenShell TokenService](drivers/kubernetes-compute/gateway-credentials.md#openshell-operator-access).

<a id="intended-credential-flow"></a>

## How Agent credentials work

1. Select a model Source, a direct Template-associated Source in `credentialSources`, a Source in a Plugin connection, or GitHub repositories for the Agent. The selection grants no access by itself.
2. OCC checks Source and repository permissions and each request's scope.
   A preset or Template approves [model or direct API requests](sandbox-policies.md#managed-requests).
   The repository grant authorizes [public metadata](repository-credentials/access-levels.md#public-repository-metadata).
   These routes apply to every Sandbox process without a network ceiling entry.
   [Actions downloads](repository-credentials/access-levels.md#github-actions-download-egress)
   retain their own executable and request limits.
3. OCC saves each binding and its approved requests in the Agent revision. Each request names the header chosen by the integration. The Sandbox enforces the network policy, and Credential Proxy injects credentials only for permitted requests. The Harness uses placeholders.
4. TokenService commits credential replacements. With OCC custody, Proxy updates existing delivery copies. With OpenShell custody, it checks the updated authoritative Provider. A failed delivery can be retried.

See [Credential Design 1.0](../../specs/rfcs/20261124-credential-design-1-0/index.md)
for the design and [Source lifecycle](../flows/credential-source-lifecycle.md)
for implementation details.

## Implementation status

| Path                    | Support and limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed model Source    | Dedicated OpenClaw and Codex support static credentials. On OpenShell, [saved Model Providers](drivers/kubernetes-compute/model-provider.md#saved-model-providers) also accept OAuth accounts and Google workload identity with OCC custody. OCC derives exact requests for every process in the Sandbox, and the Installation ceiling does not gate them. Dedicated Codex also accepts a built-in device-login Source or a static Codex PAT. [Native model requests](credential-sources/managed-static.md#native-model-requests)                                                                                                                                                                                                  |
| Console and Agent API   | Credentials creates static, Google workload identity or Template OAuth Sources and starts Codex login. Agents can reuse or switch compatible ready model Sources. [Create Agent](console/create-and-deploy.md#create-an-agent) can queue deployment when a Dedicated Preset specifies the model Source.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Native Git              | Dedicated Codex and Dedicated OpenClaw (service mode) can share a GitHub installation token. Each Agent keeps its own repository policy. Register the GitHub App Client in the Agent's Namespace. OCC custody also accepts an Installation Client. [Repository credentials](repository-credentials.md)                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Plugin Sources          | OCC freezes the Template policy for OAuth and static MCP selections. PluginDriver filters tools for deployment. See [Workspace verification](../testing/plugins.md#verify-google-workspace-delivery) and [live Slack OAuth checks](https://github.com/openclaw/openclaw-enterprise/pull/4673). Static Slack MCP remains unverified.                                                                                                                                                                                                                                                                                                                                                                                                |
| Direct Template Sources | OCC admits direct Namespace `static` and verified `manual` OAuth Sources attached via `credentialSources[].environment`, enforces exact principal permissions and normalized Configuration environment collision checks, freezes the Template version, and records `consumer: { kind: "credential_source", sourceId }` bindings. OpenShell enforces DNS port-443 HTTP routes (adding explicit `HEAD` deny rules when `GET` is allowed without `HEAD`), live per-binding withdrawal, and OAuth/static push recipient checks. The [Strands Box Credential Proxy](drivers/strands-box.md#use-a-managed-openai-source) delivers each revision’s approved bindings separately. Box can use renewed OAuth credentials without a restart. |
| Custody and delivery    | OCC TokenService stores private material and Proxy owns delivery copies. With [OpenShell custody](credential-sources/openshell.md), Proxy attaches the Source's own Provider for static credentials, controlled OAuth accounts and GitHub App Sources. Each Sandbox can bind a Source once. Stop and withdrawal detach Providers. Source deletion removes them. Use Stop before replacing an active managed deployment.                                                                                                                                                                                                                                                                                                            |
| Refresh and withdrawal  | With OCC custody, Proxy updates delivery copies and checks serving receipts. Scheduled Git maintenance retries pending delivery with the stored token. With OpenShell custody, Proxy checks the Source's Provider. Verify delivery in the running Sandbox. See [retry](#retry-credential-delivery) and [withdrawal](credential-sources/withdrawal.md).                                                                                                                                                                                                                                                                                                                                                                             |

OpenShell may inject a credential into a matching plaintext HTTP request on
port 443 or a [custom model port](credential-sources/managed-static.md#custom-openai-compatible-endpoints).
Executable rules include descendant processes. The Provider restricts substitution to
`Authorization` but cannot enforce an exact Bearer prefix. Sandbox attach, detach, and activation address the
Sandbox by name. On [managed stock Box](drivers/strands-box.md#use-a-managed-openai-source),
each Dedicated Codex Agent needs a static OpenAI model Source. Stop the Agent
before rotating a static key. An unmatched request can carry an opaque
placeholder without the key. See the [Credential Proxy limits](drivers/credential-proxy.md#limits).

Live verification at `a009380c` covered Dedicated Codex OAuth and Git rotation in one
Agent, plus Git read, push, withdrawal and direct TCP denial. A fresh combined
deployment on the merged code and a genuine Codex PAT turn remain unverified. [Cutover verification](https://github.com/openclaw/openclaw-enterprise/pull/7224)

### JWT Bearer templates

Select **OAuth → JWT Bearer**. The Google preset fills editable settings, not a provider identifier.
You can save Templates but not yet register signing Clients or enroll Sources through the API.

[Driver support](../flows/credential-source-lifecycle.md#1-register-a-source):

- **OCC:** Installation or Namespace Clients. Rotation replaces the RSA key. Changing its ID requires re-registration.
- **OpenShell:** Namespace Workspace Secret. Gateway renewal requires the token URL as audience, scopes in the JWT and no key ID. The subject is optional.

### Codex account model requests

The built-in device login profile defines these requests for every Sandbox
process on `chatgpt.com:443`. The Installation ceiling does not restrict them.

- `POST /backend-api/codex/responses`
- `GET /backend-api/wham/accounts/check`
- `GET /backend-api/wham/config/bundle`

Enabled hosted plugins add [selected requests](drivers/codex-plugin.md#hosted-plugin-requests)
on the same origin. OCC refuses alternate workspace origins. The [Proxy limits](drivers/credential-proxy.md#limits) apply to all these requests.

## Register a source

For [Google workload identity](../guides/console/google-workload-identity.md),
send `type: "gcp-workload-identity"`, `name`, `connectionTemplateId` and
`serviceAccountEmail`. Creation requires Namespace Source `create` and
Installation `administer`. The target account and Template are immutable.
OCC TokenService verifies the Installation’s federation source before it
issues or renews a token. It refuses missing or mismatched credentials
without trying another identity. The Source becomes ready only after Google
issues the first access token. Use it with a saved Model Provider on
OpenShell, not as a direct or Plugin binding. The API never returns the token.

For example, register an OpenAI API key as a managed static Source with `POST /namespaces/:namespaceId/credential-sources`:

```json
{
  "name": "Model access",
  "type": "static",
  "config": { "provider_preset": "openai" },
  "secret": "<credential>"
}
```

The caller needs `credential_source:create` on a ready Namespace. The response contains the Source ID and metadata, never the credential. See [managed static sources](credential-sources/managed-static.md) for the complete API and first-deployment example. To create a Template-backed OAuth Source, start the separate [browser consent workflow](connection-templates.md#connect-an-account). TokenService creates that Source only after the provider returns a grant. The built-in Codex OAuth choice uses Agent device login and requires both Namespace Agent `create` and Credential Source `create`.

## Read and list sources

Exact GET requires `credential_source:read` and returns all nonsecret metadata for that Source, even when TokenService cannot report refresh status. List requires Namespace `read` and includes only Sources the caller may read. A saved `ready` state does not establish that a deployment can use the Source.

OCC uses the recorded TokenService instance for Source status, replacement, refresh, and deletion.

With OpenShell custody, the API and Console show `registering` while OCC confirms
an OAuth grant or waits for the first GitHub installation token. Only a `ready`
Source can serve an Agent. If registration stops, OCC cleans up interrupted
[GitHub registrations](credential-sources/openshell.md#github-app-custody).
For OAuth, follow [account recovery](credential-sources/openshell.md#if-enrollment-stops).

An associated Source reports `connectionTemplateId`. For Template-based OAuth, `OAuthCredentialSource.consent` records the original Template version, OAuth client, principal and scopes. A successful Codex device login creates a `builtin_codex` Source with trusted account metadata and the fixed issuer/client preset. It needs no Template.

A listed associated Source also reports `directCapable`, the list-time result for a [direct binding](#bind-a-source-to-an-agent): the Source is `ready`, the selected TokenService instance owns it, and its Template (with active consent, for OAuth) qualifies. It is no error contract: saving separately checks `operate` and validates each binding.

## Bind a source to an Agent

When you save an Agent draft, specify the model Source in both `harnessAuth` and `credentialSources`. For [guided provisioning](../flows/agent-provisioning.md), specify the Source once in `harnessAuth`. The Worker adds the matching `credentialSources` entry.

To attach a qualifying Template-associated Source directly without a Plugin, add it to `credentialSources` with a unique placeholder `environment` variable name:

```json
{
  "credentialSources": [
    { "sourceId": "cs_model" },
    { "sourceId": "cs_crm", "environment": "CRM_API_TOKEN" }
  ],
  "harnessAuth": { "method": "credential_source", "sourceId": "cs_model" }
}
```

Direct Template bindings require `environment` (and forbid `environment` on `harnessAuth.sourceId` and GitHub repository Sources). The name must be an uppercase POSIX identifier unique across the Agent's direct Sources, cannot use reserved runtime names or prefixes (`OPENAI_API_KEY`, `CODEX_ACCESS_TOKEN`, `GITHUB_TOKEN`, `OPENCLAW_`, `CODEX_`, `OCE_`, `GIT_`, `GH_`, or blocked host/loader/OpenClaw names), and cannot collide with Configuration `secretBindings`, normalized Configuration `env` or `env.vars` keys (trimmed names and OpenClaw aliases such as `Z_AI_API_KEY` to `ZAI_API_KEY`), model, Plugin, or repository projection environments. Saving the Agent checks the name rule, the other direct names and Configuration `secretBindings`; an update repeats that check only when it changes the Sources or the Configuration. Deployment checks every collision listed here against the current Configuration.

Direct bindings qualify only against Namespace-visible Templates whose destinations all use DNS hostnames (not IPv4 literals), port `443`, canonical HTTP paths without percent-escapes (`%`, because the Sandbox matches decoded paths), and uppercase standard HTTP methods (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`):

- A `static` direct Source requires a Static Template.
- An `oauth2-refresh-token` direct Source requires a configured `manual` OAuth Template with active matching `connection_template` consent and non-empty standard HTTP `methods` on every destination. `manual` Templates omitting `methods` remain Plugin-only, and `mcp_discovery` Templates are refused for direct binding.

On OpenShell, a direct `GET`-only route such as `/v1/**` denies `HEAD` on `/v1` and its descendants. On a new deployment, OCC rejects a narrower `HEAD` grant there because the denial takes precedence. A `HEAD` grant on the full subtree or an ancestor covers all those paths. Disjoint grants remain independent.

For a Plugin, select the Source once in its credential slot. OCC includes it in admission without a separate `credentialSources` entry. A Plugin Source must reference a Connection Template. A model Source used only by `harnessAuth` can omit the Template.

OCC looks up only the Source-associated Template ID and resolves its current version when it checks a selection and again at deployment. OAuth consent retains its separate original version and client. For an HTTP Plugin, a credential-bearing request must match a reviewed Plugin operation and a destination in that Template version. Direct Template Sources require a Sandbox. Embedded OpenClaw and Kubernetes without a Sandbox refuse them. OCC records `consumer: { kind: "credential_source", sourceId }` with explicit HTTP `allowedRequests` for `binary: "/**"`.

Dedicated OpenClaw sets each verified OpenShell placeholder as its variable in the worker process and records it in worker tool data (`directCredentialPlaceholders`). Tools lack that environment, so OCE adds the `direct-credentials` skill: run credentialed commands through `/usr/local/lib/oce/openshell-direct-credentials.cjs`, which sets the placeholders and prints none. OpenShell projects Bearer REST policies, supports coexistence with `repository` bindings on `api.github.com:443` for disjoint paths, and supports live per-binding withdrawal.

The [Strands Box Credential Proxy](drivers/strands-box.md#use-a-managed-openai-source)
also requires disjoint path prefixes on each host across bindings and public
routes. For example, `/v1/reports/**` and `/v1/reports-archive/**` are disjoint.
Box reads renewed OAuth credentials from the revision’s refresh Secret.

Direct REST Templates for GitHub require routes disjoint from managed repository access and public metadata. The [public Git default](repository-credentials/public-git-reads.md#conflicts-with-agent-access) reserves `github.com:443`. For GitHub repository workflows, prefer [Repository Access](repository-credentials.md), which tracks repositories by immutable ID across renames, enforces Namespace `apiLimits`, and mints short-lived repository-scoped GitHub App tokens. A manual OAuth Template can authorize a new destination for an existing Source. The grant still uses its original issuer and client and the scopes granted by the provider. An issuer change requires new consent. Each Agent revision records the admitted Template ID and version and keeps its executable, permitted requests and credential projection when the Template changes.

The caller needs the corresponding Agent permission and `credential_source:operate` on each affected Source. Deployment requires both the caller and the Agent service principal to have `credential_source:operate` on each Source. With OCC-managed transactional Native IAM, deployment can create a missing exact Agent grant when the caller may operate the Source. Otherwise, grant the Agent access with a [Namespace Role and AccessBinding](authorization.md#manage-namespace-policy). Saving an eligible Plugin selection under Native IAM grants the Agent service principal exact Source `operate` access in the same transaction.

OCC checks the complete policy against the selected Sandbox and Credential Proxy before it saves a revision or queues work. See [implementation status](#implementation-status) for supported and verified Plugin paths. The static HTTP policy limits credential injection by endpoint, method, and path. The provider enforces the credential’s permissions. See the [Proxy Driver reference](drivers/credential-proxy.md) for the accepted MCP limits.

## Use a Codex PAT Source

A static `codex-pat` model Source grants [seven base requests](credential-sources/managed-static.md#codex-pat)
with a temporary transport exception. Enabled hosted plugins add
[selected requests](drivers/codex-plugin.md#hosted-plugin-requests).
For hosted discovery, [enroll the PAT](../guides/deploy/credential-lifecycle.md#enroll-a-codex-pat-source)
and grant the caller Source `operate`. The Codex Plugin Driver verifies the account with the issuer.

## Update a source

Send PATCH with `credential_source:update`. [Managed static updates](credential-sources/managed-static.md#update-a-source) replace the write-only credential or change its provider association. TokenService renews OAuth grants with the original consent settings. Current delivery-update limitations are in [implementation status](#implementation-status).

## Request renewal

Send `POST /namespaces/:namespaceId/credential-sources/:credentialSourceId/rotate`
with `credential_source:update` on the exact Source. For Google workload identity and OAuth, OCC TokenService
renews the credential and pushes the replacement through Credential Proxy.
With [OpenShell custody](credential-sources/openshell.md#oauth-accounts), the
Gateway renews it in the Source's Provider. The selected TokenService also renews
[GitHub installation tokens](credential-sources/openshell.md#github-app-custody)
automatically. Use `PATCH` to replace a static credential.

If an OAuth Source reports `consent_upgrade_required`, [reconnect the account](connection-templates.md#reconnect-an-incompatible-grant). OCC stops renewing the incompatible grant. Updating the Template or retrying rotation cannot restore it.

## Retry credential delivery

Send `POST /namespaces/:namespaceId/agents/:agentId/credentials/push` with `{"sources":"all"}` or a `sources` array of 1–64 distinct Source IDs. OCC selects Credential Proxy bindings from the deployed Agent revision and excludes a binding as soon as OCC records its withdrawal. The caller needs `agent:operate` on that exact Agent and `credential_source:update` on every selected Source. The Agent service principal must still have `credential_source:operate` on each Source. OCC rejects the whole request if any selected Source is ineligible or unauthorized, before it notifies Proxy or resolves a credential.

If the Agent service principal has lost Source access, ask an Installation administrator to restore its `credential_source:operate` grant, then retry credential delivery.

Check each Source result even when the API returns HTTP `200`. Each result
is `succeeded`, `resolution_failed` or `delivery_failed`. A failure leaves
other results and stored credentials intact. A retry uses the current credential
and can affect other Agents bound to the Source.

- With OCC custody and OpenShell Proxy, a shared static or OAuth Source can
  return `delivery_failed` if another Agent lost `credential_source:operate`.
  Find its `agentId` in the `credential-source.delivery-recipient-warning` log.
  Restore the grant or withdraw that Agent's binding.
- With OpenShell custody, `succeeded` confirms the Provider. For renewable
  Sources, OpenShell must also report the credential ready. Verify delivery
  in the running Sandbox.

See the [credential lifecycle flow](../flows/credential-source-lifecycle.md#retry-delivery).

## Withdraw a source from an Agent

Withdrawal removes an Agent's access without deleting the Source. See [withdrawal](credential-sources/withdrawal.md) and [implementation status](#implementation-status).

## Delete a source

Use `DELETE /namespaces/:namespaceId/credential-sources/:credentialSourceId` to retire a Source. With OCC custody, Proxy retires delivery copies before TokenService removes the credential. A Proxy failure returns `503` and retains the Source and credential for retry. With OpenShell custody, TokenService deletes the authoritative Provider and profile.

Static deletion requires `credential_source:delete`. An OAuth owner can disconnect with exact Source read and operate permissions. Other callers need `credential_source:delete`. A blocking reference, including a Configuration Gateway binding or saved Plugin selection, returns `409` before OCC changes the Source or records OAuth revocation. Clear the saved selection and, for a deployed binding, use the authorized Agent withdrawal and remove the remaining references. The Worker can retry pending OAuth retirement after a Proxy failure. See [managed static deletion](credential-sources/managed-static.md#delete-a-source) and [OAuth consent](connection-templates.md#connect-an-account).

## Errors

See the operation-specific [managed static reference](credential-sources/managed-static.md) and [OAuth consent reference](connection-templates.md#connect-an-account).

## Related

- [Credential source lifecycle flow](../flows/credential-source-lifecycle.md)
- [Connection Templates](connection-templates.md)
- [OpenShell custody](credential-sources/openshell.md)
- [Credential Proxy](drivers/credential-proxy.md)
