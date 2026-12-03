# Credential sources

A CredentialSource is a Namespace resource. The selected TokenService maintains
Sources for static credentials, OAuth grants, and finite GitHub installation
tokens. A Source can reference a Connection Template. The Source API exposes
metadata and controls access to the Source. Ordinary credential-free metadata
reads use separate Sandbox network access and return the upstream response; they
do not need a Source. The older [protected metadata Source](credential-sources/protected-repository-metadata.md)
is deprecated and retired from Credential Design 1.0, pending code removal.
[Runtime Secret placement](drivers/kubernetes-compute/storage-and-credentials.md#runtime-credentials)
covers Channel and Gateway Secret delivery. An authorized caller can also select a ready static OCC-owned Source for a dedicated Kubernetes Gateway through [Configuration secret bindings](configuration/secrets.md#secret-bindings), independently of any Proxy binding.

<a id="intended-credential-flow"></a>

## How Agent credentials work

1. Select a model Source, a direct Template-associated Source in `credentialSources`, a Source in a Plugin connection, or GitHub repositories for the Agent. The selection grants no access by itself.
2. OCC checks exact Source and repository permissions. It applies the Installation's network ceiling and matches the requested operations against a provider preset or the Source's Connection Template, scoped to [an executable or every process in the Agent](drivers/credential-proxy.md#interface).
3. OCC saves each binding and its approved requests in the Agent revision. Each request names the header chosen by the integration. The Sandbox enforces the network policy, and Credential Proxy injects credentials only for permitted requests. The Harness uses placeholders.
4. TokenService commits credential replacements. With OCC custody, Proxy updates existing delivery copies. With OpenShell custody, it checks the updated authoritative Provider. A failed delivery can be retried.

See [Credential Design 1.0](../../specs/rfcs/20261124-credential-design-1-0/index.md)
for the design and [Source lifecycle](../flows/credential-source-lifecycle.md)
for implementation details.

## Implementation status

| Path                    | Support and limits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Managed model Source    | Dedicated OpenClaw and Codex support static OpenAI Responses credentials. OCC derives exact first-deployment requests when the Installation allows the stock runtime executable. Dedicated Codex also accepts a built-in device-login Source or a static Codex PAT. [Native model requests](credential-sources/managed-static.md#native-model-requests)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Console and Agent API   | Credentials creates static or Template OAuth Sources and starts Codex login. Agent drafts reuse or switch compatible ready model Sources. See [Console Agent creation](console/create-and-deploy.md#create-an-agent). The Agent API requires the model Source in both `harnessAuth` and `credentialSources`; deploy the saved draft. Guided creation with a managed Source returns `409`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Native Git              | Native OpenShell Git supports Dedicated Codex. TokenService maintains a finite installation token for a Namespace Source. The Source uses an Installation or same-Namespace GitHub App Client. Each Agent gets its own admitted Repository policy. [Repository credentials](repository-credentials.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Plugin Sources          | OCC admits Template-backed OAuth and static MCP selections and freezes their Template policy. PluginDriver filters discovered tools to deployable selections. A live Slack OAuth Agent tool and an unselected-tool denial were verified in [#4673](https://github.com/openclaw/openclaw-enterprise/pull/4673). Live Google OAuth and static Slack execution remain unverified.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Direct Template Sources | OCC admits direct Namespace `static` and verified `manual` OAuth Sources attached via `credentialSources[].environment`, enforces exact principal permissions and normalized Configuration environment collision checks, freezes the Template version, and records `consumer: { kind: "credential_source", sourceId }` bindings. Dedicated OpenClaw records placeholders in worker tool data (`directCredentialPlaceholders`), which `/usr/local/lib/oce/openshell-direct-credentials.cjs` reads; the bundled `direct-credentials` skill tells the Agent to use it. OpenShell enforces DNS port-443 HTTP routes (adding explicit `HEAD` deny rules when `GET` is allowed without `HEAD`), live per-binding withdrawal, and OAuth/static push recipient checks. Strands Box admits direct API bindings on stock-grant Agents for endpoints configured in `policy.network.endpoints`, using `credsd://api_<N>` for both fixed static (`expires_at` omitted) and hot-reloaded rotating OAuth Sources (zero direct keys in launcher env), with prefix-overlap refusal. |
| Custody and delivery    | OCC TokenService stores private material and Proxy owns delivery copies. The [OpenShell preview](credential-sources/openshell.md) attaches the Source's own Provider for static credentials and controlled OAuth accounts. Each Sandbox can bind a Source once. GitHub App Sources require OCC TokenService. Stop and withdrawal detach Providers. Source deletion removes them. Use Stop before replacing an active managed deployment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Refresh and withdrawal  | OCC custody updates delivery copies and checks serving receipts. For OpenShell custody, manual push verifies Provider metadata; verify the running Sandbox separately. Before renewal is due, Git maintenance retries recorded pending delivery with the committed version. See [retry](#retry-credential-delivery) and [withdrawal](credential-sources/withdrawal.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

OpenShell may inject a credential into a matching plaintext HTTP request on
port 443 or a [custom Codex model port](credential-sources/managed-static.md#custom-openai-compatible-endpoints).
Executable rules include descendant processes. The Provider restricts substitution to
`Authorization` but cannot enforce an exact Bearer prefix. Sandbox attach, detach, and activation address the
Sandbox by name. The [Strands Box preview](drivers/strands-box.md#use-a-managed-openai-source)
also supports one dedicated Codex Agent with one static OpenAI Source (stop before rotation).
See [Credential Proxy](drivers/credential-proxy.md) for admission
and enforcement limits.

Live verification at `a009380c` covered Dedicated Codex OAuth and Git rotation in one
Agent, plus Git read, push, withdrawal and direct TCP denial. A fresh combined
deployment on the merged code and a genuine Codex PAT turn remain unverified. [Cutover verification](https://github.com/openclaw/openclaw-enterprise/pull/7224)

### Codex account model requests

Without a matching Agent grant, OCC adds the exact requests below when the
Installation ceiling allows one stock Codex executable. The built-in Codex
account Source permits only that executable and `chatgpt.com:443`:

- `POST /backend-api/codex/responses`
- `GET /backend-api/wham/accounts/check`
- `GET /backend-api/wham/config/bundle`

Alternate workspace origins are refused. The OpenShell HTTPS substitution limit
above applies to these matches.

## Register a source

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

Exact GET requires `credential_source:read` and returns all nonsecret metadata for that Source, even when TokenService cannot report refresh status. List requires Namespace `read` and includes only Sources the caller may read. A Source's saved `ready` state does not establish whether a particular deployment can use it.

OCC uses the recorded TokenService instance for Source status, replacement, refresh, and deletion.

With OpenShell custody, an OAuth Source can appear in `registering` while OCC
confirms enrollment. Only a `ready` Source can serve an Agent. If setup failed,
follow [account recovery](credential-sources/openshell.md#if-enrollment-stops).

An associated Source reports `connectionTemplateId`. For Template-based OAuth, `OAuthCredentialSource.consent` records the original Template version, OAuth client, principal and scopes. A successful Codex device login creates a `builtin_codex` Source with trusted account metadata and the fixed issuer/client preset. It needs no Template. Both kinds expose only nonsecret metadata.

## Bind a source to an Agent

For model authentication, specify the same Source in `credentialSources` and `harnessAuth`. To attach a qualifying Template-associated Source directly without a Plugin, add it to `credentialSources` with a unique placeholder `environment` variable name:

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

OCC looks up only the Source-associated Template ID and resolves its current version when it checks a selection and again at deployment. OAuth consent retains its separate original version and client. For an HTTP Plugin, a credential-bearing request must match a reviewed Plugin operation and a destination in that Template version. For a direct Template Source, OCC requires a Sandbox (Embedded OpenClaw and no-Sandbox Kubernetes fail closed) and expands the binding into `consumer: { kind: "credential_source", sourceId }` with explicit HTTP `allowedRequests`: whole-Agent Sandboxes use `subject: "agent"`, while OpenShell requires a single exact matching binary grant (for example, `binary: "/usr/bin/curl"`) and replaces the overlapping port-443 L4 network rule. Dedicated OpenClaw sets each verified OpenShell placeholder as its variable in the worker process and records it in the worker execution tool data (`directCredentialPlaceholders`). OpenClaw tools do not get the worker environment, so OCE adds the bundled `direct-credentials` skill, which tells the Agent to run each credentialed command as `/usr/local/lib/oce/openshell-direct-credentials.cjs COMMAND [ARGUMENT]...`. The reader sets each placeholder under its variable name and prints none. OpenShell projects Bearer REST policies (including explicit `HEAD` deny rules when `GET` is permitted without `HEAD`), supports coexistence with `repository` bindings on `api.github.com:443` for disjoint paths, and supports live per-binding withdrawal; Strands Box admits direct bindings on stock-grant Agents whenever every destination host is listed on port `443` in `policy.network.endpoints`, using `credsd://api_<N>` for fixed static Sources (`expires_at` omitted, verified in `materialProof`) and `-refresh` hot-reload for rotating OAuth Sources (see [Strands Box](drivers/strands-box.md)). Direct REST Templates may target `github.com` or `api.github.com` on admin-approved routes disjoint from any Repository Access grant (including public repository metadata routes). For GitHub repository workflows, prefer [Repository Access](repository-credentials.md), which tracks repositories by immutable ID across renames, enforces Namespace `apiLimits`, and mints short-lived repository-scoped GitHub App tokens. A manual OAuth Template can authorize a new destination for an existing Source. The grant still uses its original issuer and client and the scopes granted by the provider. An issuer change requires new consent. Each Agent revision records the admitted Template ID and version and keeps its executable, permitted requests and credential projection when the Template changes.

The caller needs the corresponding Agent permission and `credential_source:operate` on each affected Source. Deployment requires both the caller and the Agent service principal to have `credential_source:operate` on each Source. With OCC-managed transactional Native IAM, deployment can create a missing exact Agent grant when the caller may operate the Source. Otherwise, grant the Agent access with a [Namespace Role and AccessBinding](authorization.md#manage-namespace-policy). Saving an eligible Plugin selection under Native IAM grants the Agent service principal exact Source `operate` access in the same transaction.

OCC qualifies the complete policy against the selected OpenShell Sandbox and Credential Proxy before it saves a revision or queues work. See [implementation status](#implementation-status) for supported and verified Plugin paths. The static HTTP policy limits credential injection by endpoint, method, and path. The provider enforces the credential’s permissions. See the [Proxy Driver reference](drivers/credential-proxy.md) for the accepted MCP limits.

## Use a Codex PAT Source

Bind a static `codex-pat` Source for model access. First deployment can use the
[seven fixed PAT requests](credential-sources/managed-static.md#codex-pat) allowed
by the Installation. A dedicated Agent with an enabled hosted plugin also receives its [selected plugin requests](drivers/codex-plugin.md#hosted-requests-with-a-managed-pat). The PAT reference describes the temporary transport exception.
For hosted Apps, [enroll the PAT](../guides/deploy/credential-lifecycle.md#enroll-a-codex-pat-source)
and grant the caller Source operate access. The Codex Plugin Driver verifies the account with the issuer. This covers Codex hosted Apps, which use their own catalog.

## Update a source

Send PATCH with `credential_source:update`. [Managed static updates](credential-sources/managed-static.md#update-a-source) replace the write-only credential or change its provider association. TokenService renews OAuth grants with the original consent settings. Current delivery-update limitations are in [implementation status](#implementation-status).

## Request renewal

Send `POST /namespaces/:namespaceId/credential-sources/:credentialSourceId/rotate` with `credential_source:update` on the exact Source. With OCC custody, TokenService renews a ready OAuth or GitHub App installation credential and pushes the replacement through Credential Proxy. With [OpenShell custody](credential-sources/openshell.md#oauth-accounts), the Gateway renews the OAuth credential in the Source's Provider. Use `PATCH` to replace a static credential.

If an OAuth Source reports `consent_upgrade_required`, [reconnect the account](connection-templates.md#reconnect-an-incompatible-grant). OCC stops renewing the incompatible grant. Updating the Template or retrying rotation cannot restore it.

## Retry credential delivery

Send `POST /namespaces/:namespaceId/agents/:agentId/credentials/push` with `{"sources":"all"}` or a `sources` array of 1–64 distinct Source IDs. OCC selects Credential Proxy bindings from the deployed Agent revision and excludes a binding as soon as OCC records its withdrawal. The caller needs `agent:operate` on that exact Agent and `credential_source:update` on every selected Source. The Agent service principal must still have `credential_source:operate` on each Source. OCC rejects the whole request if any selected Source is ineligible or unauthorized, before it notifies Proxy or resolves a credential.

If the Agent service principal has lost Source access, ask an Installation administrator to restore its `credential_source:operate` grant, then retry credential delivery.

The response has one result per selected Source: `succeeded`, `resolution_failed`, or `delivery_failed`. Backend failures appear in these results with HTTP `200`; they do not hide successful results or roll back the credential held by TokenService. Retry does not replace the Source credential. In the native OpenShell preview, `succeeded` confirms Provider metadata; it does not prove that a running Harness used the replacement. A retry for a shared Source can affect other Agents bound to it. On OpenShell with OCC custody, `delivery_failed` for a shared static or OAuth Source can mean another bound Agent has lost `credential_source:operate` on it; OCC logs `credential-source.delivery-recipient-warning` with that `agentId`. Withdraw that Agent's binding or restore its grant. See the [OCC custody lifecycle flow](../flows/credential-source-lifecycle.md#retry-delivery) for execution.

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
- [OpenShell custody preview](credential-sources/openshell.md)
- [Credential Proxy](drivers/credential-proxy.md)
