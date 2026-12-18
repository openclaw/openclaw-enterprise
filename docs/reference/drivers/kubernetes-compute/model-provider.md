# Configure model providers for Agent revisions

## Saved Model Providers

Open **Model providers** in the Console sidebar. If you can create Agents in
the selected Namespace, you can browse saved providers, model names, IDs and
defaults without a credential. A provider appears while at least one of its
Connection Templates approves the inference request. Your credential determines
which models you can use.

Installation administrators see the full catalog, including providers that
need a Template update. To publish a provider, choose **Add model provider**,
name the endpoint and enter the server’s HTTPS base URL. Use the host root
(for example, `https://models.example.com`) or include the server’s base path.
Include `/v1` only if the server uses it. Omit the operation path. The Console
appends it to the base URL when you choose the API format.

To use a provider with an Agent, check `savedModelProviders` in the
Namespace's [Agent capabilities](../../api.md#get-namespacesnamespaceidagentcapabilities).
OpenShell with Credential Proxy reports `true`. On managed stock Strands Box,
you can browse the catalog, but Create Agent does not offer saved providers.

On supported Installations, administrators can also select
**Create Agent → Basics → Add model provider**.
The same editor publishes to the Installation catalog.
The form selects the provider if it is available to the Namespace and supports
a Harness.

| Request at the host root                 | API format                                                                            | Dedicated Harness on OpenShell |
| ---------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------ |
| `POST /responses` with `input`           | [OpenAI Responses](https://platform.openai.com/docs/api-reference/responses/create)   | Codex or OpenClaw              |
| `POST /chat/completions` with `messages` | [OpenAI Chat Completions](https://platform.openai.com/docs/api-reference/chat/create) | OpenClaw                       |

Check the preview. Select one or more Installation-wide Connection Templates.
Each must approve the inference POST, including the host, port and path.
For example, offer both options below for the same endpoint and model list:

- **API key**: Select or create a Static Template. Use a DNS name or a
  [private IPv4 address](../../credential-sources/managed-static.md#custom-openai-compatible-endpoints).
- **OAuth account**: [Set up a manual OAuth Template and Client](../../connection-templates.md)
  first. Use a DNS name and explicitly select `POST` for the inference path.

In **Create Agent**, select an existing **Model credential** or **Add new credential…**.
Only a new credential needs a Template choice, and only if several match.

For OAuth, both the Template at sign-in and its current version must approve
the request. Reconnect if the issuer or token URL changes, or if the original
grant did not cover the new route. TokenService renews the access token
without redeployment. The Harness receives a placeholder. Review the
[OpenShell transport limits](../credential-proxy.md#limits).

Under **Models offered by this provider**, choose how to build the checklist:

- **All discovered models** (`discovery: "all"`, the Console default) shows
  every model the selected credential lists. Leave `models` empty or add overrides.
- **Specific models** (`discovery: "specific"`) shows only IDs in both the
  saved list and the discovery results. To use the saved list without discovery,
  clear **Show only models listed for the selected credential**. The API omits
  `discovery` for that setting. Existing providers keep it off until you enable it.

Review the separate `GET <baseUrl>/models` request before saving. OCC sends it
when an Agent creator [selects a Namespace credential](../../console/create-and-deploy.md#create-an-agent),
not when you publish the provider. The provider stores neither the credential nor its results.
An optional default applies only if the model is available. You can override
display names, token limits and prices.

OCC lists models from the API Pod, independently of Compute. The provider must
be reachable from that Pod for discovery to work. OCC rejects redirects and
limits the lookup to 10 seconds, 4 MiB per response, 10 pages and 10,000 IDs.

The provider API reads and writes `connectionTemplateIds`. The Namespace
catalog omits IDs of Templates that no longer approve the request.

To create or provision an Agent, send `modelProviderId` and one Namespace Source
in `harnessAuth.sourceId`. OCC checks that Source's own Template. Another
Template cannot authorize the Source, even for the same URL. On update, omit
`modelProviderId` to keep the selection or send `null` to clear it. If you clear
a provider that uses OAuth, replace or remove its account binding in the same update.

On each deployment, OCC resolves the selected IDs and current settings
without listing models again.
Removing a selected model or the Source's Template can block the next deployment.
OCC does not switch credentials. Running revisions keep their saved route and models.
A named provider rejects inline Harness overrides.

## Defaults without a saved provider

For OpenAI API keys, a valid [deployment override](#deployment-overrides)
takes precedence. Otherwise the default depends on the Harness and key.

- For **Dedicated OpenClaw with a managed static model Source**, Compute reads
  `api` and `baseUrl` from the selected entry in `models.providers` in the Agent Configuration.
  Changing the Installation default alone leaves this route unchanged.
- For **Dedicated Codex**, or **Embedded OpenClaw**, Compute
  uses the Installation default. If you omit it, Compute uses
  `https://api.openai.com/v1` and the Harness's native API defaults.

Set the Installation default in `drivers.compute.configuration.runtime.modelProvider`.

```yaml
modelProvider:
  protocol: openai-responses
  baseUrl: https://models.example.com/v1
```

Compute translates the selected provider into each Harness's native configuration.
Without a saved provider, model IDs and metadata remain in the Agent’s Configuration.
Other providers and ChatGPT account authentication keep their existing paths.

| Field                         | Requirement                         | Behavior                                                               |
| ----------------------------- | ----------------------------------- | ---------------------------------------------------------------------- |
| `protocol`                    | Required when the object is present | `openai-responses` or `openai-completions`. Codex requires Responses.  |
| `baseUrl`                     | Required when the object is present | HTTPS base URL with an optional path. Omit the operation path.         |
| `supportsStandaloneWebSearch` | Optional boolean                    | Declares support for Codex standalone web search. Defaults to `false`. |

For a Dedicated Harness with a managed key, also check
[credential destination authorization](#credential-destination-authorization).
Use [Embedded OpenClaw](gateway-credentials.md#embedded-openclaw) only for
testing. Its Gateway and tools can read the startup key directly. Credential
Proxy rules do not restrict how they use that copy.

Before relying on a custom Responses endpoint for Codex, [verify a real conversation and tool call](../../../guides/operate/model-verification.md#qualify-a-custom-codex-provider). A successful startup probe does not establish tool compatibility.

## Harness behavior

Codex receives the endpoint in its generated provider configuration. Its Gateway
keeps the fail-closed HTTP transport URL and uses authenticated app-server
transport. Source authorization never overrides the inference endpoint.

For OpenClaw, Compute replaces the default OpenAI URL in model metadata with
the selected endpoint. Custom URLs and API adapters must match the selected
provider, even with an override. Compute checks every Embedded model row and
every row it renders for Dedicated OpenClaw. For a custom endpoint, Dedicated
OpenClaw needs a Credential Source. Whether you select a saved provider or
write the Configuration yourself, you can omit the context window, maximum
output tokens and pricing. OpenClaw uses its catalog and defaults. If you
supply prices, include input, output, cache read and cache write.

New deployments save requested overrides in `harness.overrides` and resolved
settings in `harness.configuration`. Compute fingerprints the saved provider.
Preparation, activation, probes, retry, and recovery use that snapshot. Changing
or removing the Installation default affects future admissions only. Missing,
malformed, or unsupported saved settings refuse execution before credential delivery
or workload changes. An unavailable endpoint does not cause fallback to a default.

To end access through a managed Source, confirm
[withdrawal](../../credential-sources/withdrawal.md). A running Agent can still
use a delivered key while withdrawal is pending. For Embedded OpenClaw and
stock Strands Box, complete Stop or retire the revision to remove its copy.

<a id="google-chat-completions" class="anchor-alias"></a>

### Vertex AI with OpenAI Chat Completions

Use **Add model provider → Google Vertex AI preset** for models that
[support Vertex AI’s Chat Completions endpoint](https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/overview).
Enter the Google Cloud project ID and location. Select **Apply Vertex AI preset**.

- **Inference base URL** tells OpenClaw where to send requests. The preset
  builds the Vertex AI URL from your project and location.
- **API format** selects the request and response format. The preset uses
  **OpenAI Chat Completions**.
- **Tool calls in OpenClaw** applies to all models on this provider.
  Choose **Standard (OpenAI)** for non-Gemini models that use
  standard tool calls, such as [GLM on Vertex AI](https://docs.cloud.google.com/gemini/platform/models/maas/capabilities/function-calling).
  The preset selects **Gemini (Google)** so OpenClaw can
  include Gemini’s thought signature on the original call when it returns the
  tool result. Switching this setting does not change the endpoint or credential.

Check the model IDs and token limits. If the catalog is empty, the preset
adds [Gemini 3.1 Flash-Lite](https://docs.cloud.google.com/gemini/platform/models/gemini/3-1-flash-lite)
as a starting point. You can replace it or add other compatible models.
The preset turns off discovery because Vertex AI lists publisher models separately.
Choose a Connection Template that approves the inference request.

For a custom gateway, set these fields directly. **Create Agent** uses
`openClawProvider` (default `openai`) for new OpenClaw Configurations.
Changing it does not rewrite existing Configurations.

If you configure Dedicated OpenClaw manually with **Gemini (Google)**, prefix the
endpoint's model ID with `google/` in `agents.defaults.model`. Use the same
reference in `agents.defaults.models` with `agentRuntime.id: openclaw`:

| Endpoint model ID              | Agent model reference                 |
| ------------------------------ | ------------------------------------- |
| `gemini-3.1-flash-lite`        | `google/gemini-3.1-flash-lite`        |
| `google/gemini-3.1-flash-lite` | `google/google/gemini-3.1-flash-lite` |

The first `google/` selects `models.providers.google` in OpenClaw. The rest is
the model ID sent to the endpoint. Without a saved provider, set the route
in that entry. The prefix does not select a credential or change which
destination the Connection Template approves.

Verify a tool call and its follow-up response before use. OpenClaw versions
affected by [the streaming signature bug](https://github.com/openclaw/openclaw/pull/226839)
can pass startup but lose the thought signature that Gemini needs after a tool call.

## Deployment overrides

A Dedicated Harness with a Source-backed OpenAI API key and no saved provider accepts a provider override. Set `harnessOverrides.modelProvider` on an ordinary or first deployment.

```json
{
  "harnessOverrides": {
    "modelProvider": {
      "protocol": "openai-responses",
      "baseUrl": "https://evaluation.example.com/v1"
    }
  }
}
```

The override replaces the whole provider object. Supply `protocol` and `baseUrl`
together. Omitting `supportsStandaloneWebSearch` sets it to `false`. Omitted
or empty `harnessOverrides` use the default for that Harness and key. OCC
rejects `null`, unknown fields, invalid values and Codex with Completions.

Console and CLI submit overrides to admission. To retain previous overrides,
submit them again. Console labels the requested URL or inherited default.
Check the Agent revision for the resolved destination. Automated image upgrades
submit the overrides from the selected baseline revision. For first-deployment
receipt recovery, supply the same normalized values. See
[Agent revisions](../../../guides/topics/agent-revisions.md).

## Use a team inference gateway on OpenShell

Choose the Harness from the API the gateway exposes for the selected model.
For a base URL of `https://models.example.com/team/ai`, the Static Template
must allow the corresponding request on `models.example.com:443`.

| Gateway protocol     | Dedicated Harness | Request                          |
| -------------------- | ----------------- | -------------------------------- |
| `openai-responses`   | Codex or OpenClaw | `POST /team/ai/responses`        |
| `openai-completions` | OpenClaw          | `POST /team/ai/chat/completions` |

### Keep team credentials separate

1. In the team’s Namespace, [create a Static Template](../../connection-templates.md#create-a-template)
   for the exact method, host, port and path. Check the
   [proxy transport and process limits](../../credential-sources/managed-static.md#custom-openai-compatible-endpoints)
   before granting access.
2. [Register a static Credential Source](../../credential-sources/managed-static.md#register-a-source)
   with that Template in the same Namespace. Use a credential the gateway
   accepts directly as a Bearer token. The built-in `openai` preset has a
   fixed destination.
3. Select the Source for the Agent, grant access to that specific Source and
   use a model ID the gateway grants to the team. An OCE Agent service
   principal controls access to the Source. The gateway sees the identity
   represented by the token. To attribute requests to separate teams, use
   distinct upstream identities and restrict who can operate each Source.

**OAuth client credentials require a token exchange.** A static model Source
sends the supplied value as the bearer credential. It cannot exchange a client
ID and secret or renew an expiring access token. Never put a client secret in
the model key field. For unattended use, arrange token acquisition and renewal
at a trusted gateway that accepts a supported credential from OCE. Keep the
upstream client secret outside the Agent and its Configuration.

### Override the first Codex deployment

If the Installation already uses the right provider, run the standard
[deployment step](../../../guides/deploy/deploy-first-agent.md#3-grant-model-access-and-deploy).
Otherwise, after granting access and provisioning transport in that step,
run this block once in the same Bash session. Replace the example URL with
the approved Responses base URL. Keep the Gateway’s loopback URL unchanged.

```bash
deploy_with_provider() {
  local revision
  deployment_preflight || return 1
  revision=$(request POST "$base/agents/$agent/deploy" --data '{
    "harnessOverrides": {
      "modelProvider": {
        "baseUrl": "https://models.example.com/team/ai",
        "protocol": "openai-responses"
      }
    }
  }' | jq -er '.data.id | strings | select(length > 0)') || return 1
  printf '%s\n' "$revision" > "$RUN_DIR/requested-revision" || return 1
  wait_deployment "$revision"
}
deploy_with_provider
```

If the response is lost, inspect the Agent’s revisions before submitting
another deployment. Check the saved revision’s `harness.configuration` for
the resolved provider. Repeat the override on later deployments that need
it. A successful chat-completions request alone cannot establish
[Codex compatibility](../../../guides/operate/model-verification.md#qualify-a-custom-codex-provider).

## Credential destination authorization

On a direct development path, select a static Source that the provider accepts
at the resolved destination. Agent code can copy the key. To end access to
any copies, revoke the key at the provider.

For a Dedicated Harness with a managed static key, OCC checks the resolved
request against the Source's preset or Connection Template. For inference,
the `openai` preset permits only `POST /v1/responses` on `api.openai.com:443`.
At the same base URL, `openai-completions` selects `POST /v1/chat/completions`,
so OCC rejects deployment with that preset.

On OpenShell, use a [saved provider](#saved-model-providers) or a
[matching Static Template](../../credential-sources/managed-static.md#custom-openai-compatible-endpoints)
for Chat Completions on Dedicated OpenClaw or another supported route outside
the preset. Any process in the Sandbox can use a permitted route. OpenShell
can also substitute the credential on a matching plaintext request.

For Dedicated Codex on OpenShell, the `openai` preset supports
[standalone web search](../../credential-sources/managed-static.md#openai-api-key).
OCC rejects `supportsStandaloneWebSearch: true` with a Static Template.

The [managed stock Strands Box profile](../strands-box.md#use-a-managed-openai-source)
requires the OpenAI preset and does not support standalone search. Changing the
Installation default or allowing a host in network policy cannot expand the
Source's grant.

When replacing an active Agent revision, check both revisions. If either
uses Credential Proxy for the model, [complete **Stop**](../../agents/deployment.md#stop-and-resume)
before deploying the replacement.

## Validation and recovery

URLs reject credentials, `@`, wildcards, whitespace, controls, queries, fragments,
port zero, and ambiguous IPv4 spellings. For a private OpenShell endpoint
such as `https://10.42.0.12:8443/v1`, approve `10.42.0.12` on port `8443`
in the Static Template. The address must be outside the
[protected cluster ranges](configuration.md#network).
If deployment fails, [check the route from the
OpenShell supervisor](../../../guides/operate/model-verification.md#check-a-private-endpoint-on-openshell).

The removed `runtime.codexModelBaseUrl` and
`runtime.codexModelSupportsStandaloneWebSearch` settings fail validation. Replace
them with the shared object and its capability field.

The `config.authorized_base_url` setting from the
[retired protected path](../../credential-sources/protected-inference.md)
does not grant access for a TokenService Source. Enroll a managed replacement,
update the Agent binding and follow the
[deployment requirements](#credential-destination-authorization).
