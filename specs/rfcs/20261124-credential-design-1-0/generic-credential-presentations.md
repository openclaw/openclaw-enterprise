---
rfc: index.md
---

# Specify how each approved request sends a credential

Git and the GitHub CLI (`gh`) can share one installation token. For a fetch,
Git sends the token as an HTTP Basic password. When `gh` opens a pull request,
it sends the same token in the `Authorization` header with the prefix `"token "`.

We propose keeping one Repository binding and specifying the **presentation**
on each approved request. The presentation says where the credential goes and
how to format it. This extends [Credential Design 1.0](installation-credential-ownership.md#prepare-an-agent-revision)
for Repository, model and Plugin requests.

## One Repository binding, two approved requests

Suppose an Agent may fetch `acme/widgets` and open a pull request there. Both
clients use a placeholder from `GITHUB_TOKEN`. The Harness configures the Git
credential helper and makes the placeholder available to `gh`. Each client
builds its own header.

The Credential Proxy must check what the client sends before it replaces the
placeholder with the token. Both rules require the approved executable and HTTPS
on port 443.

| Request                                            | What the Proxy must check                                                         |
| -------------------------------------------------- | --------------------------------------------------------------------------------- |
| `POST github.com/acme/widgets.git/git-upload-pack` | HTTP Basic username `x-access-token`, with the placeholder as the entire password |
| `POST api.github.com/repos/acme/widgets/pulls`     | `Authorization` value exactly `"token "` followed by the placeholder              |

The Proxy must reject Basic on the pull request route, even with the right
placeholder. If the Agent loses permission to open pull requests, remove that
rule and keep fetch access. A fetch grant does not allow a push.

Git also sends `GET /acme/widgets.git/info/refs?service=git-upload-pack` to discover
refs. The existing Repository adapter checks the `service` query. The shared HTTP
request match cannot express that check. Keep discovery in the adapter until the
shared rules can express and enforce the same restriction.

### Current Repository delivery

Today one binding uses the `github_repository` profile. When OpenClaw Control
Plane (OCC) owns the credential, the OpenShell Proxy pushes one Provider copy
for that binding. [Strands Box](https://github.com/openclaw/openclaw-enterprise/pull/7744)
can produce a Basic Git route and an optional REST route with the `"token "`
prefix from the same binding. To qualify either runtime, show that it rejects
requests with the wrong format even when the destination is correct.

## How OCC and the Proxy apply a rule

The binding identifies the Credential Source, the consumer and the environment
variable that holds the placeholder. Its `bindingRef` links it to the rules for
that binding.

1. **Approve requests.** OCC derives Repository operations from grants and policy.
   Each operation has a reviewed format. OCC includes the pull request rule
   only when the Agent may publish there.
   For a Plugin or model, the reviewed slot or profile supplies the format.
   OCC saves the rules in the Agent revision. The caller binding a Source cannot
   change the format.
2. **Prepare the deployment.** The Worker passes `input.bindings[].binding` and
   `input.injectionPolicies` to `CredentialProxyDriver.configureDeployment()`.
   The Proxy and Sandbox Drivers must refuse a binding if the runtime cannot
   enforce every rule or if overlapping rules would permit the wrong format.
3. **Check each request.** Network policy determines which requests can leave the
   Sandbox. Within that access, the Proxy can replace the placeholder only when
   the request and its presentation match the same rule.

## Rule format

Each entry in `CredentialInjectionPolicy.allowedRequests` specifies one presentation.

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

Current managed model presets and Plugin slots use Bearer. Other clients use
[API key headers](https://learn.microsoft.com/en-us/azure/foundry/openai/latest)
or [HTTP Basic](https://www.twilio.com/docs/usage/requests-to-twilio).

| Header name                                | Required value format     |
| ------------------------------------------ | ------------------------- |
| `authorization` for Bearer                 | `prefix` with `"Bearer "` |
| `authorization` for the pull request above | `prefix` with `"token "`  |
| `x-api-key`                                | `raw`                     |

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

## Native OpenShell custody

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

Keep Source enrollment and client administration unchanged. Each reviewed consumer
must declare its presentation before OCC approves the binding. Any public Template
or model API that accepts these declarations must use the same type. The specific
API changes still need review.

### IAM

No changes. Permission to bind a Source does not let a caller expand the reviewed rule.

### Database entities

No new entity. Store the presentation once per rule in the Agent revision.
OCC retains no additional usable Source value.

### Driver contracts

Use a read-only list of `CredentialInjectionRule` in `CredentialInjectionPolicy.allowedRequests`.
Keep `DeploymentRequestMatch` for network access. Remove
`DeploymentCredentialBinding.projection.presentation` and keep the environment
variable. PluginDriver supplies the reviewed presentation. The Proxy and Sandbox
derive their runtime rules from the saved rules. TokenServiceDriver keeps custody
and manages Source updates as before.

## Simplifications

One type replaces the Repository format profile and the separate Plugin and model
formats. Remove the `x-api-key` special case when its reviewed profile declares the
equivalent raw header.

Fixing a format at Source enrollment would tie the Source to its first consumer.
A Provider per format would duplicate credentials without improving enforcement.
Keep one lifecycle for updates, pushes, retries and cleanup.

## Acceptance criteria

- **Repository.** Fetch with stock Git and open an approved pull request with `gh`.
  Verify both outgoing formats share one Source and binding. Reject swapped
  schemes, incorrect Basic usernames, misplaced passwords, incorrect prefixes
  and unauthorized methods, paths or repositories.
  Send no credential on failure. Withdraw publication and verify fetch still works.
- **Static Source.** Exercise each supported presentation with a real reviewed consumer
  without a provider-type allowlist. Verify success at the approved location. At the
  same destination, reject a different header, scheme, query parameter, value format,
  path or subtree boundary before substitution.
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
