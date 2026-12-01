---
rfc: index.md
---

# Admit generic credential presentations

Git and `gh` can use the same installation token from one Repository binding. Git sends HTTP Basic for a fetch. `gh` sends `Authorization: token <token>` for an approved REST request. A single format on the binding cannot describe both. A hostname alone cannot say which repository or operation may receive the token.

This proposed amendment extends the [Installation credential ownership amendment](installation-credential-ownership.md#prepare-an-agent-revision). It also covers model and Plugin requests. Current managed model presets and Plugin slots use Bearer. Other clients use an [API key header](https://learn.microsoft.com/en-us/azure/foundry/openai/latest) or [HTTP Basic](https://www.twilio.com/docs/usage/requests-to-twilio).

## Decision

Keep one Source and one binding for the Repository. Put the presentation on each approved injection rule. The binding identifies the Source, consumer, and placeholder environment. Its `bindingRef` links it to the injection policy. Each entry in `CredentialInjectionPolicy.allowedRequests` pairs the existing request match with the only presentation permitted for that request.

OCC derives Repository operations from the approved repository grants and policy, then applies the reviewed presentation for each operation. A reviewed Plugin slot or model profile supplies the presentation for its own operations. OCC saves the resulting rules in the Agent revision. The requester cannot choose a different format when binding a Source. Network policy still decides which requests can leave the Sandbox. An injection rule can authorize substitution only within that access.

The Worker passes the bindings in `input.bindings[].binding` and the rules in `input.injectionPolicies` to `CredentialProxyDriver.configureDeployment()`. The Proxy and Sandbox Drivers validate that their runtime can enforce the full request match and the presentation together. If the runtime cannot enforce a rule, or overlapping rules would allow the wrong format, the Drivers refuse the binding. TokenService continues to own the Source and its lifecycle.

### One Repository binding, two approved requests

Suppose an Agent may fetch `acme/widgets` and open a pull request there. These two example rules share the `GITHUB_TOKEN` binding. Both retain the admitted caller and require HTTPS on port 443.

| Approved HTTPS request                             | Required presentation                                                                                    |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `POST github.com/acme/widgets.git/git-upload-pack` | HTTP Basic with username `x-access-token` and the placeholder as the entire password before substitution |
| `POST api.github.com/repos/acme/widgets/pulls`     | `Authorization` with the literal prefix `"token "` followed by the placeholder                           |

A fetch grant does not authorize a push. OCC emits the second rule only if the Agent may publish pull requests for that repository. The Proxy must reject Basic on that rule even though the token is the same.

Git also discovers refs with a separate GET. For a fetch, its approved operation includes `info/refs?service=git-upload-pack`. The current Repository adapter checks the service query. The shared HTTP request match has no query selector. Keep that check on the existing path. A Driver cannot move discovery to generic rules until those rules can express and enforce the same restriction.

The Harness configures the Git credential helper to supply the username and placeholder password. Git constructs the Basic header. The Harness makes the placeholder available to `gh`, which constructs its own header. The Proxy enforces what the client actually sent before substituting the token. It needs no GitHub-specific policy or client setup to interpret these two rules.

### Rule format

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

For a header or query parameter, `raw` permits only the placeholder as the value. `prefix` requires a nonempty literal followed by the placeholder. Store header names in lowercase. Bearer uses `name: "authorization"` and `prefix: "Bearer "`. The REST example uses the same header and `prefix: "token "`. An `x-api-key` profile uses `raw`. Check each occurrence of a named query parameter against the declared format after decoding.

For `basic`, the Proxy must parse a valid base64-encoded Basic Authorization value. When the rule specifies a username, require that exact username and the placeholder as the entire password. The Git rule uses `{ kind: "basic", username: "x-access-token" }`. A declaration that omits the username permits substitution in either Basic component. A Driver cannot substitute that broader form for a rule that fixes the username.

A path template starts with `/` and has exactly one `{credential}` slot as a complete path segment. The `path` presentation matches that path. `path_subtree` also matches its slash-delimited descendants. The Proxy serializes the credential into that segment under the admitted wire-path rules. It checks both the original placeholder path and the outbound path against the separately admitted destination, method, and operation selector. It rejects an invalid encoding, a change to segment boundaries, or expansion outside the admitted operation.

The current operation selector supports literal paths and terminal `/**` subtrees, not credential slots. A path presentation can therefore use an existing subtree only when the template and every permitted expansion remain inside it. A literal operation cannot authorize an unknown credential-bearing outbound path. Refuse that combination until a separately reviewed operation-template contract can express it. A presentation cannot authorize network access by itself.

## Current Repository delivery

Today OCC uses the `github_repository` profile on one binding. With OCC custody and the OpenShell Proxy, one Provider copy serves that binding. [Strands Box](https://github.com/openclaw/openclaw-enterprise/pull/7744) can render separate Git and REST routes from the same binding. Its Git route uses Basic and its optional REST route uses `"token "`. The client can construct the expected header even when the runtime accepts other formats. Qualifying a Driver requires showing what the runtime rejects.

The proposal replaces this profile as the description of wire formats. Repository policy still decides which operations to approve. A second binding, grant, or Provider copy solely for another wire format would duplicate ownership and would not make the Proxy enforce it.

## Native OpenShell custody

For an OpenShell-owned Source, delivery attaches the authoritative Provider without exporting the credential or creating another Provider containing the same value. A Source can be reused by bindings whose admitted presentations differ. A new binding must not mutate that Provider's profile, change another binding's effective presentation, or grant the union of those presentations to either binding. The current preview refuses two bindings of one native Source in the same Sandbox. Keep that refusal until OpenShell can distinguish the bindings and enforce their separate authority.

OpenShell 0.1.9 (`ce58cf8e9b953281352d98a637e41616295b1318`) supports profile styles `bearer`, `basic`, `header`, `query`, and `path`. OpenShell 0.1.11 also supports `path_subtree`. The profile declaration belongs to a Provider credential, while the Sandbox endpoint's credential binding selects a Provider by name. That interface cannot select an independent presentation for each request in one binding. Both 0.1.9 and the [0.1.11 resolver](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-core/src/provider_credentials.rs#L1459-L1464) check header placement. For an Authorization header, they cannot distinguish `bearer` from `basic` by location. Neither verifies the exact scheme, Basic username, or literal `"token "` prefix. Query placement likewise does not restrict the format of the matching parameter value. Strict enforcement depends on [independent binding presentation](https://github.com/ai-openshell/openshell/issues/5963) and [exact credential value format](https://github.com/ai-openshell/openshell/issues/5964). They do not authorize duplicate Source custody or weaker admission. The earlier first-run Bearer exception remains limited to its recorded scope. It does not approve a new presentation exception.

Admission must determine support from the selected Proxy/Sandbox pair and actual installed Gateway/supervisor capability. An SDK's ability to serialize a profile field is not enforcement proof. Except for the recorded first-run exception, native delivery must refuse a presentation until a qualified runtime can install and enforce the exact binding.

OpenShell's request-body and WebSocket-text rewriting use separate endpoint opt-ins. They do not follow from any profile presentation, and enabling either can bypass ordinary profile placement checks. Supporting those opt-ins requires a reviewed rule specifying the allowed message location, request operation, and content limits. This amendment does not grant them implicitly. AWS SigV4 signing uses multiple credential values and signing-specific request rules. It remains outside this proposal.

## Interface changes

### API

Source enrollment and client administration do not change. A reviewed consumer declaration must expose its typed presentation before OCC can admit a binding. If OCE accepts those declarations through a public Template or model API, that schema must carry the same canonical type. The exact API change needs review.

### IAM

No changes. Existing Source binding authority does not let a caller widen the consumer's reviewed presentation.

### Database entities

No new entity. The admitted revision stores the presentation once on each injection rule. OCC retains no additional usable Source value.

### Driver contracts

Change `CredentialInjectionPolicy.allowedRequests` to carry `CredentialInjectionRule[]` as a read-only list. Keep `DeploymentRequestMatch` unchanged for network access. Remove `DeploymentCredentialBinding.projection.presentation` from the admitted binding. Its projection keeps the environment. PluginDriver exposes the reviewed presentation used at admission. Proxy and Sandbox derive their runtime rules from the saved injection rules. TokenServiceDriver custody and update contracts are unchanged.

## Simplifications

One presentation type replaces provider-specific presentation names and separate Plugin/model enums. Remove the old `x-api-key` special case when its reviewed profile can declare the equivalent raw header. Do not introduce a second Source update, push, retry, or credential export lifecycle.

A simpler design could fix one presentation when a Source is enrolled. That would make Source custody depend on its first consumer and prevent reuse across differently admitted bindings. A Provider per presentation would duplicate usable material and require another synchronization and cleanup lifecycle. Neither preserves the selected ownership model.

## Acceptance criteria

- With one Source and one Repository binding, use stock Git to fetch and `gh` to submit an approved pull request. Verify the exact outgoing formats and one shared credential lifecycle. Refuse a swapped scheme, a wrong Basic username or password placement, a wrong prefix, and an unapproved method, path, or repository. A failed check sends no credential upstream. Removing publication permission must leave approved fetches usable.
- A real reviewed consumer can bind a static Source using each supported presentation without a provider-type allowlist. A request at the admitted location succeeds. A request to the same destination with a different header, scheme, query parameter or value format, path, or subtree boundary fails before substitution.
- Bind one native Source to two separately authorized consumers with different presentations. Each receives its own authorized presentation. Changing or withdrawing one binding does not change the other. Replacing the Source credential updates both through the existing lifecycle. OCC retains no usable Source secret, and native Source update and cleanup use the existing lifecycle.
- For an installed runtime lacking exact enforcement for any required rule, preparation fails explicitly without changing existing bindings or copying the Source value. `path_subtree` remains unavailable on 0.1.9.
- For path presentations, qualify an allowed substitution within an admitted subtree, refusal with a literal exact operation, rejection of encoded delimiters or normalization that changes a segment, and rejection at the subtree boundary.
- Record the tested OCC commit, Gateway/supervisor image digests, actual launched versions, selected SDK version, real API/PostgreSQL path, admitted rules, allowed/denied request evidence, and genuine Agent workflow outcome. Tests with no real Proxy or runtime prove only their stated layer.

## Open decisions and dependencies

The OpenShell maintainers must define how each request selects a placement and enforces its exact value format, including Authorization schemes and raw versus prefixed header and query values. OCE reviewers must approve the shared typed declaration and decide whether separately reviewed body or WebSocket rules belong in a later extension. No additional custody or security exception is proposed here.
