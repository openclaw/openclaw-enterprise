# Configure model providers for Agent revisions

For OpenAI API keys, a valid [deployment override](#deployment-overrides)
takes precedence. Otherwise the default depends on the Harness and key.

- For **Dedicated OpenClaw with a managed static model Source**, Compute reads
  `api` and `baseUrl` from `models.providers.openai` in the Agent Configuration.
  Changing the Installation default alone leaves this route unchanged.
- For **Dedicated Codex**, **Embedded OpenClaw** or a direct Secret, Compute
  uses the Installation default. If you omit it, Compute uses
  `https://api.openai.com/v1` and the Harness's native API defaults.

Set the Installation default in `drivers.compute.configuration.runtime.modelProvider`.

```yaml
modelProvider:
  protocol: openai-responses
  baseUrl: https://models.example.com/v1
```

Compute translates the selected provider into each Harness's native configuration.
Model IDs and OpenClaw model metadata remain in the Agent's Configuration.
Other providers and ChatGPT account authentication keep their existing paths.

| Field                         | Requirement                         | Behavior                                                                  |
| ----------------------------- | ----------------------------------- | ------------------------------------------------------------------------- |
| `protocol`                    | Required when the object is present | `openai-responses` or `openai-completions`. Codex requires Responses.     |
| `baseUrl`                     | Required when the object is present | HTTPS endpoint ending in `/v1`, optionally after a prefix such as `/api`. |
| `supportsStandaloneWebSearch` | Optional boolean                    | Declares support for Codex standalone web search. Defaults to `false`.    |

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
every row it renders for Dedicated OpenClaw. Dedicated OpenClaw requires
complete model metadata and a Credential Source for custom endpoints.
Direct Secret keys for Dedicated OpenClaw can use only OpenAI's default endpoint.

For either Dedicated Harness, if the Installation offers a managed preset
that matches the model request, OCC rejects a direct Secret. Enroll the key
as a TokenService Source and select it for Harness authentication.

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

## Deployment overrides

Only a Dedicated Harness with a Source-backed OpenAI API key accepts a provider
override. Set `harnessOverrides.modelProvider` on an ordinary or first deployment.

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

## Credential destination authorization

For a Dedicated Harness with a managed static key, OCC checks the resolved
request against the Source's preset or Connection Template. For inference,
the `openai` preset permits only `POST /v1/responses` on `api.openai.com:443`.
At the same base URL, `openai-completions` selects `POST /v1/chat/completions`,
so OCC rejects deployment with that preset.

On OpenShell, register a Source with a
[matching Static Template](../../credential-sources/managed-static.md#custom-openai-compatible-endpoints)
for Chat Completions on Dedicated OpenClaw or another supported route outside
the preset. Any process in the Sandbox can use a permitted route. OpenShell
can also substitute the key on a matching plaintext request.

For Dedicated Codex on OpenShell, the `openai` preset supports
[standalone web search](../../credential-sources/managed-static.md#openai-api-key).
OCC rejects `supportsStandaloneWebSearch: true` with a Static Template.

For [managed stock Strands Box](../strands-box.md#use-a-managed-model-source),
use the OpenAI preset for Responses and optional standalone search. Use a
matching Static Template for a custom Responses endpoint. A network rule
alone cannot authorize injection.

When replacing an active Agent revision, check both revisions. If either
uses Credential Proxy for the model, [complete **Stop**](../../agents/deployment.md#stop-and-resume)
before deploying the replacement.

## Validation and recovery

URLs reject credentials, `@`, wildcards, whitespace, controls, queries, fragments,
port zero, and ambiguous IPv4 spellings. OpenShell requires DNS hostnames for
managed model routes. Dedicated native OpenClaw retains its HTTPS port 443 restriction.
Check [Kubernetes egress policies](networking-and-isolation.md) if an approved
endpoint is unreachable.

The removed `runtime.codexModelBaseUrl` and
`runtime.codexModelSupportsStandaloneWebSearch` settings fail validation. Replace
them with the shared object and its capability field.

The `config.authorized_base_url` setting from the
[retired protected path](../../credential-sources/protected-inference.md)
does not grant access for a TokenService Source. Enroll a managed replacement,
update the Agent binding and follow the
[deployment requirements](#credential-destination-authorization).
