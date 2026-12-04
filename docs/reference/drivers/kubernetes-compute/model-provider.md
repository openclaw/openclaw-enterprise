# Configure model providers for Agent revisions

Set `drivers.compute.configuration.runtime.modelProvider` in the Installation
to set the default OpenAI-compatible endpoint for new Codex and OpenClaw revisions:

```yaml
modelProvider:
  protocol: openai-responses
  baseUrl: https://models.example.com/v1
```

Compute translates this object into each Harness's native configuration.
Model IDs and OpenClaw model metadata remain in the Agent's Configuration.
The setting applies to OpenAI API-key authentication, including source-backed
keys. Other providers and ChatGPT account authentication keep their existing paths.

| Field                         | Requirement                         | Behavior                                                                         |
| ----------------------------- | ----------------------------------- | -------------------------------------------------------------------------------- |
| `protocol`                    | Required when the object is present | `openai-responses` or `openai-completions`. Codex requires Responses.            |
| `baseUrl`                     | Required when the object is present | HTTPS endpoint ending in `/v1`, optionally after a prefix such as `/api`.        |
| `supportsStandaloneWebSearch` | Optional boolean                    | Defaults to `false`; declares the endpoint's Codex standalone-search capability. |

Omitting the object uses OpenAI's default endpoint and native API defaults.
Custom OpenAI URLs in Agent Configuration must match the resolved revision provider.
For managed keys, also check [credential destination authorization](#credential-destination-authorization).

Before relying on a custom Responses endpoint for Codex, [verify a real conversation and tool call](../../../guides/operate/model-verification.md#qualify-a-custom-codex-provider). A successful startup probe does not establish tool compatibility.

## Harness behavior

Codex receives the endpoint in its generated provider configuration. Its Gateway
keeps the fail-closed HTTP transport URL and uses authenticated app-server
transport. Source authorization never overrides the inference endpoint.

Embedded and dedicated native OpenClaw receive the shared API adapter and URL.
Compute translates the native default OpenAI URL in model metadata to the selected
endpoint. It checks every embedded model row and every row rendered for dedicated
native OpenClaw. A different custom URL or API adapter is rejected. Dedicated
native OpenClaw still requires complete model metadata and a Credential Source
for custom endpoints; direct Secret-backed keys remain restricted to OpenAI's
default endpoint.

New deployments save requested overrides in `harness.overrides` and resolved
settings in `harness.configuration`. Compute fingerprints the saved provider.
Preparation, activation, probes, retry, and recovery use that snapshot. Changing
or removing the Installation default affects future admissions only. Missing,
malformed, or unsupported saved settings refuse execution before credential delivery
or workload changes. An unavailable endpoint does not cause fallback to a default.
Stop the Agent or withdraw its credential authorization to revoke access; changing
a default is not revocation.

## Deployment overrides

Ordinary and first-deployment requests accept optional `harnessOverrides`:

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

The provider replaces the whole default object. Require `protocol` and `baseUrl`
together; omitted `supportsStandaloneWebSearch` means `false`. Omitted or empty
overrides inherit the current default. `null`, unknown fields, invalid values,
unsupported Harnesses, and Codex with Completions are refused.

Explicit provider overrides require source-backed OpenAI API-key authentication.
Direct Secret authentication uses Installation defaults. ChatGPT authentication
and unrelated providers do not accept this override. Existing topology limits
still apply: the bundled OpenShell source path requires a dedicated Harness.

An ordinary deployment without overrides uses current defaults. Console and CLI
submit overrides directly to admission; retaining previous requested overrides
submits them explicitly. Console labels the requested URL or inherited default;
the admitted revision records the resolved destination. Automated image upgrades submit the selected baseline revision's
requested overrides. First-deployment identity includes normalized overrides;
receipt recovery must include the same values. See [Agent revisions](../../../guides/topics/agent-revisions.md).

## Credential destination authorization

For a managed static key, OCC checks the resolved model request against the
Source's preset or Connection Template. The `openai` preset permits inference
at the default OpenAI endpoint. To use a
[custom endpoint on OpenShell](../../credential-sources/managed-static.md#custom-openai-compatible-endpoints),
register a Source with a Static Template that permits the request. Check the
transport limit before deployment. OpenShell can also substitute the key on
a matching plaintext request.

Complete **Stop** before replacing an active managed revision. Deploy a new
revision with that Source and endpoint. The retired protected path's
`config.authorized_base_url` does not grant access for a TokenService Source.

The [managed stock Strands Box profile](../strands-box.md#use-a-managed-openai-source)
requires the OpenAI preset. Changing the Installation default or allowing a
host in network policy cannot expand the Source's grant.

## Validation and recovery

URLs reject credentials, `@`, wildcards, whitespace, controls, queries, fragments,
port zero, and ambiguous IPv4 spellings. OpenShell requires DNS hostnames for
managed model routes. Dedicated native OpenClaw retains its HTTPS port 443 restriction.
Existing [egress policies](networking-and-isolation.md) remain in force; endpoint
configuration or authorization does not grant network access.

The removed `runtime.codexModelBaseUrl` and
`runtime.codexModelSupportsStandaloneWebSearch` settings fail validation. Replace
them with the shared object and its capability field.

For a Source from the [retired protected path](../../credential-sources/protected-inference.md),
enroll a managed replacement, update the Agent binding and deploy a new revision.
