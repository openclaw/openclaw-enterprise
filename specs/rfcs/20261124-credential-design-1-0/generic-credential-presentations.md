---
rfc: index.md
---

# Specify how each request sends a credential

An Agent's model client sends `Authorization: Bearer <placeholder>`. Another
client expects a key in an `x-api-key` header. The Credential Proxy needs to
know exactly where it may replace a placeholder with a real credential.

We propose that **each integration declare where and how its client sends a
credential**. This declaration is the `CredentialPresentation`. OpenClaw Control
Plane (OCC) copies it into each approved request rule. The Proxy and Sandbox
Drivers translate those rules into runtime configuration.

Today a [binding](installation-credential-ownership.md#prepare-an-agent-revision)
connects a Credential Source to a consumer and names one format or profile.
Putting the format on each request lets the same binding serve operations that
send the credential differently.

## Who sets the presentation?

The integration author sets the format in code or a reviewed release. An operator
selects the integration, binds a Source and grants access. This proposal adds
no administrator setting for a header, prefix or other placement.

| Integration | Where the format comes from                                                                                                                                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model       | The [model preset](../../../apps/controller/src/composition/model-credential-presets.ts) declares a presentation alongside each destination.                                                                                |
| Plugin      | The [Plugin Driver](../../../packages/contracts/src/drivers/plugin/deployment.ts) takes the format from the reviewed release or built-in adapter. It declares the format for each request that uses a connected credential. |
| Repository  | The code that builds each supported Repository operation declares its format. Grants determine which operations an Agent may use.                                                                                           |

OCC derives the allowed requests from these declarations and the Agent's access.
It checks the Source, applicable Connection Template, grants and Installation
limits. For example, a
[Static Bearer Template](../../../docs/reference/connection-templates.md#create-a-template)
allows only Bearer authentication. OCC must reject an integration that asks
to put that credential in `x-api-key`. It must also reject a missing format
on a request that needs a credential. Network access alone never authorizes
substitution.

## How a model request reaches the Proxy

Suppose an operator selects OpenAI Responses and binds an API key. The preset
declares a header named `authorization` with the literal prefix `"Bearer "`.

### What OCC saves

OCC saves the binding and its injection policy in the Agent revision. The
`model` binding identifies the Source and the placeholder environment variable
`OPENAI_API_KEY`. The following example shows the proposed saved policy for
one approved executable. OCC copies `presentation` from the preset.

```yaml
bindingRef: model
allowedRequests:
  - binary: /usr/local/bin/node
    host: api.openai.com
    ports: [{ from: 443, to: 443 }]
    requestPolicy: { type: http, method: POST, path: /v1/responses }
    presentation:
      kind: header
      name: authorization
      value: { kind: prefix, prefix: "Bearer " }
```

### What the Drivers install

The [Worker](../../../apps/controller/src/worker.ts) calls
`CredentialProxyDriver.configureDeployment()` with the saved bindings and
`input.injectionPolicies`. The Proxy Driver matches `bindingRef` to
`input.bindings[].binding` to find the authorized Source and environment
variable. The Proxy or runtime supplies a placeholder for that binding.

The Driver translates the rule into settings the actual proxy understands.
For example, in OpenShell the Sandbox endpoint selects a Provider. Its
[credential profile](../../../apps/controller/src/backends/openshell.ts) can
specify `authStyle: "bearer"` and `headerName: "authorization"`. OpenShell
never needs to parse the OCC type.

The Proxy and Sandbox Drivers must verify that the runtime can enforce the
whole rule, including HTTPS and the exact prefix. Refuse the binding if any
check is unavailable or if overlapping rules weaken it.
The [stock OpenShell versions below](#openshell-support) lack the exact prefix
check, so they cannot enforce this example in full.

### What happens on a request

On a runtime that supports the rule, the client receives a placeholder in
`OPENAI_API_KEY` and builds its usual header. The runtime checks the caller,
HTTPS destination, method and path. The Proxy requires the entire header
value to equal `Bearer <placeholder>`. It replaces just the placeholder with
the bound key and forwards the request.

If the client sends the placeholder in `x-api-key`, omits the Bearer prefix
or uses a different path, the Proxy must refuse substitution. No key goes
upstream. The Proxy needs no knowledge of the model or its configuration.

## Example with two formats on one binding

Git and the GitHub CLI (`gh`) illustrate why the presentation belongs on each
request. Suppose an Agent may fetch `acme/widgets` and open a pull request there.
Both operations use one installation token. The Git helper supplies a username
and placeholder password. Git and `gh` each build their own header.

OCC saves both rules under `bindingRef: repository`. Both require the approved
caller and HTTPS on port 443.

| Request                                            | Required presentation                                                                |
| -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `POST github.com/acme/widgets.git/git-upload-pack` | HTTP Basic with username `x-access-token` and the placeholder as the entire password |
| `POST api.github.com/repos/acme/widgets/pulls`     | `Authorization` with exactly `"token "` followed by the placeholder                  |

Reject Basic on the pull request route. Withdrawing publication removes only
the second rule. A fetch grant does not allow a push.

Git also discovers refs with `GET /acme/widgets.git/info/refs?service=git-upload-pack`.
Keep the Repository adapter's `service` check until the shared request match
can express and enforce that query restriction.

Today the binding uses the `github_repository` profile. With OCC custody,
the OpenShell Proxy pushes one Provider copy for the binding.
[Strands Box](../../../apps/controller/src/drivers/sandbox/strands-box-config.ts)
already renders separate Git and REST routes. With the proposed rules its
Driver can take the Basic placement and REST prefix directly from each rule.
It still has to enforce them.

## Rule format

Each entry in `CredentialInjectionPolicy.allowedRequests` specifies one presentation.
For example, an integration that sends an API key unchanged can declare
`{ kind: "header", name: "x-api-key", value: { kind: "raw" } }`. A Driver that
already enforces raw headers can support that format without provider-specific code.

```ts
type CredentialValueFormat =
  { readonly kind: "raw" } | { readonly kind: "prefix"; readonly prefix: string };

type CredentialPresentation =
  | { readonly kind: "header"; readonly name: string; readonly value: CredentialValueFormat }
  | { readonly kind: "basic"; readonly username?: string }
  | { readonly kind: "query"; readonly parameter: string; readonly value: CredentialValueFormat }
  | { readonly kind: "path"; readonly template: string }
  | { readonly kind: "path_subtree"; readonly template: string };

type CredentialInjectionRule = DeploymentRequestMatch & {
  readonly presentation: CredentialPresentation;
};
```

**Headers and query parameters.** Store header names in lowercase. For `raw`,
the placeholder must be the entire value. For `prefix`, require the exact nonempty
prefix followed by the placeholder. Check every occurrence of a named query
parameter after decoding it.

**Basic authentication.** Parse a valid base64-encoded Basic Authorization value.
The Git rule uses `{ kind: "basic", username: "x-access-token" }`. When a rule
fixes the username, require that exact username and the placeholder as the entire
password. Only a rule that omits `username` permits substitution in either component.

**Paths.** A template starts with `/` and contains exactly one `{credential}` slot
that occupies a whole segment. For example, `path` with `/accounts/{credential}`
matches that path alone. `path_subtree` also matches slash-delimited descendants.

The approved operation must cover the template and every permitted substitution.
The current HTTP selector supports literal paths and subtrees ending in `/**`.
For example, `/accounts/**` can cover the slot above. A literal path cannot cover
an unknown credential. Refuse that combination until a separate review extends
the selector to support slots.

The Proxy must encode the credential as one segment under the existing
[request path rules](../../../packages/contracts/src/request-path.ts).
Check the placeholder request and the outgoing request against the approved
destination, method and path. Reject invalid encoding, changes to segment
boundaries and any result outside the approved operation.

## OpenShell support

For an OpenShell-owned Source, attach the existing Provider without exporting
or copying its credential. Bindings can require different presentations. Adding
a binding must preserve the Provider profile and every other binding's rules.
Each binding gets only its own permissions. The preview still refuses two bindings
for the same native Source in one Sandbox until OpenShell can enforce them separately.

[OpenShell 0.1.9](https://github.com/ai-openshell/openshell/blob/ce58cf8e9b953281352d98a637e41616295b1318/crates/openshell-core/src/provider_credentials.rs)
supports `bearer`, `basic`, `header`, `query` and `path` profiles.
[OpenShell 0.1.11](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-core/src/provider_credentials.rs#L1459-L1464)
adds `path_subtree`. Both versions have two limits.

- **Choosing the presentation.** The Sandbox endpoint selects a Provider by name.
  The profile belongs to the Provider credential. OpenShell needs a way to
  [select the presentation for each request](https://github.com/ai-openshell/openshell/issues/5963).
- **Checking the value.** OpenShell checks the header or query location. It cannot
  enforce the exact Authorization scheme, Basic username or literal `"token "` prefix.
  It also cannot enforce the query value format. Both Repository rules above need
  [exact value checks](https://github.com/ai-openshell/openshell/issues/5964).

Check the selected Proxy and Sandbox with the installed Gateway and supervisor.
With either stock version, the Drivers must refuse the proposed Repository
rules even if the SDK accepts the fields. The existing
[first-run Bearer exception](installation-credential-ownership.md#amendment-start-a-fresh-harness-at-activation)
keeps its original scope.

## Interface changes

### API

No public API changes. Adding support for administrator-defined formats would
require separate review, including which Sources and Templates could use them.

### IAM

No changes. Permission to bind a Source does not let a caller expand the reviewed rule.

### Database entities

No new entity. Store the presentation once per rule in the Agent revision.
OCC retains no additional usable Source value.

### Driver contracts

- Model presets and Repository policy supply a presentation with each operation
  that needs a credential.
- In `PluginDriver.describeDeployment()`, pair each connected credential's
  network requirement ID with its presentation. Network-only requirements
  have none. For `PluginDriver.hostedAccountRequests()`, OCC applies the approved
  model account format to those additional requests on the existing binding.
- Use a read-only list of `CredentialInjectionRule` in
  `CredentialInjectionPolicy.allowedRequests`. Keep `DeploymentRequestMatch`
  for network access. Remove `DeploymentCredentialBinding.projection.presentation`
  and keep the environment variable. TokenService custody and updates stay unchanged.

## Simplifications

One type replaces the Repository format profile and the separate Plugin and model
formats. Remove the `x-api-key` special case once its profile declares a raw header.

Fixing a format at Source enrollment would tie the Source to its first consumer.
A Provider per format would duplicate credentials without improving enforcement.
Keep one lifecycle for updates, pushes, retries and cleanup.

## Acceptance criteria

- **Model and Plugin.** Trace a preset and a Plugin declaration through the saved
  revision, Driver configuration and a real request. Verify the exact outgoing
  header. Reject a caller override, a missing declaration and a format incompatible
  with the Template. A network-only request must receive no credential.
- **Repository.** Fetch with stock Git and open an approved pull request with `gh`.
  Verify both outgoing formats share one Source and binding. Reject swapped
  schemes, incorrect Basic usernames, misplaced passwords, incorrect prefixes
  and unauthorized methods, paths or repositories.
  Send no credential on failure. Withdraw publication and verify fetch still works.
- **Static Source.** Exercise each supported presentation with a compatible Source
  and a reviewed consumer. The Proxy must work without a provider-type allowlist.
  Verify success at the approved location. At the same destination, reject a
  different header, scheme, query parameter, value format, path or subtree
  boundary before substitution.
- **Paths.** Verify substitution inside an approved subtree. Reject literal operations
  with slots, encoded delimiters, normalization that changes a segment and requests
  outside the subtree.
- **Native Source.** Authorize two consumers with different presentations. Verify
  that each gets only its own format. Replace the credential and verify both bindings
  receive the update. Change or withdraw one binding without affecting the other.
  Exercise cleanup and confirm OCC retains no usable Source secret.
- **Unsupported runtime.** Fail preparation explicitly without copying the Source
  value or changing existing bindings. Include `path_subtree` on OpenShell 0.1.9.
- **Evidence.** Record the OCC commit, Gateway and supervisor image digests, launched
  versions, SDK version, real API and PostgreSQL flow, saved rules, allowed and
  denied requests, and outcome of a genuine Agent workflow. Limit claims to the
  components exercised when a test omits the real Proxy or runtime.

## Open decisions and dependencies

OpenShell maintainers must define how to select and enforce each request's format,
including raw and prefixed header and query values.
OpenClaw Enterprise reviewers must approve the shared type.

OpenShell can also rewrite request bodies and WebSocket text. Those endpoint options
can bypass profile checks. No presentation enables them. Any future support
requires a separately reviewed rule for message location, operation and content limits.
AWS SigV4 uses multiple values and signing rules and stays outside this proposal.
