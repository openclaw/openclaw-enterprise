---
rfc: index.md
---

# Choose the credential header for each approved request

A binding connects one Credential Source to a consumer. The consumer may use
the same credential in several requests. For example, a Plugin might send a
key in `Authorization` for one operation and in `x-api-key` for another.

For 1.0, we propose **one header per request rule**. A binding can have many
rules. The integration declares the header for each operation. The client
formats its value. The Credential Proxy checks where it may replace a
placeholder with the real credential.

OpenShell 0.1.11 has a narrower limit. All rules that use the same stored
Provider credential must agree on one header. Other Drivers can support
different headers when their runtimes can enforce the individual rules.

## One binding with two headers

Suppose a reporting Plugin uses one key to read reports and start exports.
The following example shows the proposed injection policy for its binding.

```yaml
bindingRef: reports
allowedRequests:
  - binary: /usr/local/bin/reports
    host: api.example.test
    ports: [{ from: 443, to: 443 }]
    requestPolicy: { type: http, method: GET, path: /reports }
    presentation: { header: authorization }
  - binary: /usr/local/bin/reports
    host: api.example.test
    ports: [{ from: 443, to: 443 }]
    requestPolicy: { type: http, method: POST, path: /exports }
    presentation: { header: x-api-key }
```

On a runtime that supports both rules, the Proxy can replace the placeholder
in `Authorization` on a report read and in `x-api-key` on an export. It must
refuse the reverse combinations, even though the host and credential match.
OpenShell must refuse this binding before launch.

## Who chooses the header?

The model preset, Plugin Driver or Repository integration declares the header
alongside each operation that needs a credential. An operator selects the
integration, Source and grants. There is no header setting for the operator
to fill in. The Agent cannot change the declaration by moving its placeholder
to another header.

## Static Templates

A **Static Template** lists the allowed destinations for a credential that
an operator supplies and replaces. TokenService does not renew it automatically.

In the reporting example, one Static Template can allow both destinations.
The integration declares which operation uses `Authorization` and which
uses `x-api-key`.

## How the Proxy applies the rules

1. **Save the rules.** OpenClaw Control Plane (OCC) checks the Source, grants,
   applicable Template and Installation limits. It saves the binding and its
   approved rules in the Agent revision. Reject missing or invalid HTTP header
   names. Store names in lowercase and compare them case-insensitively.
2. **Configure the runtime.** The Worker sends the bindings and their request
   policies to `CredentialProxyDriver.configureDeployment()`. The Proxy Driver
   joins them by `bindingRef`. Within a binding, reject overlapping rules
   that assign different headers to the same request. Across bindings, the
   Proxy and Sandbox must keep each placeholder within its own rules or
   refuse the deployment.
3. **Substitute the credential.** The client builds its normal request with
   the placeholder. The caller, HTTPS destination, operation and header must
   match the **same rule** before the Proxy substitutes the credential.
   Keep all method, path and protocol restrictions. Network access alone
   never authorizes substitution.

For example, the [OpenAI Responses preset](../../../apps/controller/src/composition/model-credential-presets.ts)
would declare `authorization` for `POST /v1/responses`. The client reads the
placeholder from `OPENAI_API_KEY` and supplies the Bearer prefix. The Proxy
preserves that prefix. No rule permits substitution in a URL, request body
or WebSocket message.

### What the destination must protect

The destination must treat the **entire header value** as sensitive. In 1.0
the Proxy need not enforce an exact prefix or Basic username. An Agent can
change the scheme or move the placeholder within the permitted header. Even
logging the decoded Basic username could then expose the credential.

Only use this contract for integrations where that assumption holds. If an
integration needs an exact prefix or a fixed Basic username for safety, refuse
the binding until the runtime can enforce that restriction. A later version
can add those constraints to `CredentialPresentation`.

This proposal revises the [earlier requirement to enforce the exact Bearer scheme](installation-credential-ownership.md#prepare-an-agent-revision).
It preserves the separate caller, routing and transport requirements. Existing
preview exceptions keep their original scope.

## Two clients can still share a header

Git and the GitHub CLI (`gh`) both use `Authorization`. Where the destinations
protect the whole value, the Repository integration can share one installation
token and one binding. Each approved operation declares `authorization`.

- For a fetch, Git encodes `x-access-token:<placeholder>` as HTTP Basic
  credentials. The Proxy decodes the value, substitutes the token and
  re-encodes it. Keep the Repository adapter's `service=git-upload-pack`
  check on ref discovery.
- For an approved pull request, `gh` sends `token <placeholder>` to the
  GitHub REST endpoint. The Proxy preserves the prefix. Withdrawing permission
  to publish removes that operation and leaves approved fetches available.

The clients must still produce requests their server accepts. A Driver can
use runtime-specific settings to support those clients. For example,
[Strands Box](../../../apps/controller/src/drivers/sandbox/strands-box/config.ts)
renders separate Git and REST routes for one binding.

## OpenShell support

[OpenShell 0.1.11](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-core/src/provider_credentials.rs#L1455-L1473)
allows one placement per stored Provider credential. Its
[header tests](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-core/src/secrets.rs#L1965-L2017)
cover both Basic and `token` in Authorization. Keep body and WebSocket rewriting
disabled because those options can bypass header placement.

During deployment, the OpenShell Driver must check all rules that use the
same stored credential, including rules in other bindings. Compare header
names case-insensitively.

- If every rule names the same header, verify that the Provider profile
  enforces it. Keep each operation's caller and destination restrictions.
  Git and `gh` meet the header requirement even though their schemes differ.
- If the rules require different headers or conflict with the profile,
  reject the proposed binding before launch. Leave existing bindings intact.
  Never broaden the profile, drop a rule or copy a native credential to make
  the binding work.

The [native OpenShell Driver](https://github.com/openclaw/openclaw-enterprise/blob/959313b14f17aefa311491610b5e9c7bf1248816/apps/controller/src/drivers/token-service/openshell/driver.ts)
currently creates an Authorization profile when it enrolls a static Source.
An `x-api-key` rule needs a compatible Provider profile. Bind a native Source
only once per Sandbox until the runtime can isolate multiple bindings.

[Independent placements](https://github.com/ai-openshell/openshell/issues/5963)
would let one stored credential serve requests with different headers.
[Exact value checks](https://github.com/ai-openshell/openshell/issues/5964)
would restrict schemes and formats. Neither is a prerequisite for the 1.0
header check.

## Interface changes

### API

Use **Static Template** in the Console and documentation. Replace
`static_bearer` with `static` in the [Connection Template API](../../../packages/contracts/src/api/connection-templates.ts)
and its callers. Use `mode: "static"` when writing a Static Template version.
Return `"static"` in `current.mode` when reading the Template. Callers cannot
override the integration's header.

### IAM

No changes.

### Database entities

The [PostgreSQL adapter](../../../packages/occ/src/state/postgres-connection-templates.ts)
derives the mode from `connection_templates.static_key`. It reads and writes
destinations in `static_key_template_versions`. The rename requires no change
to stored Templates.

Save the header on each injection rule in the Agent revision. Reject deployment
if a rule lacks a header or the Driver cannot enforce its saved restrictions.

### Driver contracts

Use the existing [injection policy](../../../packages/contracts/src/credential-deployment.ts)
to hold the list of request and header pairs.

```ts
type CredentialPresentation = {
  readonly header: string;
};

type CredentialInjectionRule = DeploymentRequestMatch & {
  readonly presentation: CredentialPresentation;
};

interface CredentialInjectionPolicy {
  readonly bindingRef: string;
  readonly allowedRequests: readonly CredentialInjectionRule[];
}
```

Remove `DeploymentCredentialBinding.projection.presentation`. The binding
keeps its Source, consumer and placeholder environment variable. Network
policy continues to use `DeploymentRequestMatch` without a presentation.
TokenService custody and renewal stay unchanged.

Model presets and Repository policy supply a presentation for each operation
that needs a credential. In [`PluginDriver.describeDeployment()`](../../../packages/contracts/src/drivers/plugin/deployment.ts),
pair each connected credential's network requirement ID with its presentation.
Network-only requirements have none. For hosted Plugin requests that share
a model account, OCC applies the approved account header to each such request.

## Simplifications

A separate list of headers on the binding would lose the association with
each operation. Keeping the header on the rule also lets OCC withdraw one
operation and its header together. One Source still handles rotation and cleanup.

## Acceptance criteria

- Create and update a Static Template with `mode: "static"`. Read it back
  from PostgreSQL through the API and verify `current.mode` and the destinations.
  Reject `static_bearer` on both writes.
- Trace a reviewed model or Plugin header through the saved revision and
  installed runtime. Accept a case variant. Reject a missing or invalid name,
  a caller override and a binding the runtime cannot enforce.
- Save the two reporting rules under one binding and verify both survive
  loading the revision. Before claiming runtime support, verify that both
  operations send the same credential in their own header. Swap the headers and
  confirm neither request releases it. Reject conflicting overlaps. Remove
  export access and verify reads still work after rotation. Check logs and
  responses for disclosure.
- Fetch with stock Git and publish an approved pull request with `gh` using
  one binding. Verify Basic substitution and the REST prefix. Withdraw
  publication and repeat the fetch. Reject an unapproved Git service.
- With OpenShell, accept rules that differ only in header capitalization.
  Reject the two reporting rules together. Also reject a conflicting header
  in a second binding for the same stored credential. Verify refusal before
  launch, preserve the original profile and verify rotation and cleanup.
- Record the OCC commit, runtime and SDK versions, Gateway and supervisor image
  digests, real API and PostgreSQL flow, saved bindings, positive and negative
  request results and a real Agent workflow. Limit claims to the layers tested.
