---
rfc: index.md
---

# Limit credential substitution to one header per binding

The client knows how to authenticate a request. For example, a model client
can send `Authorization: Bearer <placeholder>`. The Credential Proxy needs to
know where it may replace that placeholder with the real key. An Agent could
also put the placeholder in a request ID that the destination logs or returns.

For 1.0, we propose that **the integration declare one allowed header on each
binding**. A binding connects a Credential Source to a consumer. The Proxy
checks the caller, destination, operation and header name. The client chooses
the authentication scheme and formats the value.

```ts
type CredentialPresentation = {
  readonly header: string;
};
```

## Who chooses the header?

The model preset, Plugin Driver or Repository integration supplies the header.
An operator selects the integration, Source and grants. There is no header
setting for the operator to fill in.

| Example                          | Header on the binding | What the client sends                                          |
| -------------------------------- | --------------------- | -------------------------------------------------------------- |
| OpenAI Responses                 | `authorization`       | `Bearer <placeholder>`                                         |
| An API that takes a key directly | `x-api-key`           | `<placeholder>`                                                |
| Git and the GitHub CLI (`gh`)    | `authorization`       | Git sends Basic credentials. `gh` sends `token <placeholder>`. |

The OpenAI binding permits substitution only in `Authorization`. Even if
another integration uses `x-api-key`, the Agent cannot move the OpenAI key
there. The binding gives the Proxy an independent check on what the client sends.

## Static Templates

Use **Static Template** for the Template that lists the allowed destinations
for a static credential. An operator supplies the value and replaces it when
needed. TokenService does not automatically renew it. Both a key sent with
Bearer authentication and a key sent directly in a named header fit this
lifecycle.

The Template limits where the credential can go. The integration specifies
the header on its binding. A Template alone cannot add support for a new
client or authorize substitution in another header.

## How the Proxy applies the binding

1. **Save the binding.** OpenClaw Control Plane (OCC) checks the Source, grants,
   applicable Template and Installation limits. It saves the integration's
   header in the Agent revision alongside the placeholder environment
   variable. Reject missing or invalid HTTP header names. Store names in
   lowercase and compare them case-insensitively.
2. **Configure the runtime.** The Worker sends the bindings and their request
   policies to `CredentialProxyDriver.configureDeployment()`. The Proxy Driver
   joins them by `bindingRef`. The Proxy and Sandbox Drivers must refuse a
   binding if they cannot enforce the policy or if overlapping rules would
   broaden it.
3. **Substitute the credential.** The client builds its normal request with
   the placeholder. The Proxy checks the approved caller, HTTPS destination,
   operation and header for that binding before substituting the credential.
   Keep all existing method, path and protocol restrictions. Network access
   alone never authorizes substitution.

For example, the [model preset](../../../apps/controller/src/composition/model-credential-presets.ts)
for OpenAI Responses would supply this part of the saved binding.

```yaml
bindingRef: model
projection:
  environment: OPENAI_API_KEY
  presentation: { header: authorization }
```

The request policy can restrict that binding to one executable and
`POST https://api.openai.com/v1/responses`. The client reads the placeholder
from `OPENAI_API_KEY`. The Proxy replaces it in the Authorization header and
preserves the client's Bearer prefix. It must never substitute this credential
in a different header, the URL, the body or a WebSocket message.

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

## Example with two clients on one binding

Git and `gh` both use `Authorization`. Where the destinations protect the
whole value, the Repository integration can declare that header once and
share one installation token. OCC still authorizes each operation separately.

- For a fetch, Git encodes `x-access-token:<placeholder>` as HTTP Basic
  credentials. The Proxy decodes the value, substitutes the token and
  re-encodes it. Keep the Repository adapter's `service=git-upload-pack`
  check on ref discovery.
- For an approved pull request, `gh` sends `token <placeholder>` to the
  GitHub REST endpoint. The Proxy preserves the prefix. Withdrawing permission
  to publish removes that operation and leaves approved fetches available.

The clients must still produce requests their server accepts. A Driver can
use runtime-specific settings to support those clients. For example,
[Strands Box](../../../apps/controller/src/drivers/sandbox/strands-box-config.ts)
renders separate Git and REST routes for one binding.

## OpenShell support

[OpenShell 0.1.11](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-core/src/provider_credentials.rs#L1455-L1473)
allows one placement per stored Provider credential. Its
[header tests](https://github.com/ai-openshell/openshell/blob/2b03ec2d43c574ebe8df85426ddb7ceb98fc50c2/crates/openshell-core/src/secrets.rs#L1965-L2017)
cover both Basic and `token` in Authorization. Keep body and WebSocket rewriting
disabled because those options can bypass header placement.

The [native OpenShell Driver](../../../apps/controller/src/drivers/token-service/openshell.ts)
currently creates an Authorization profile when it enrolls a static Source.
For example, an `x-api-key` binding needs a Provider credential configured
for that header. At deployment, verify the profile against the binding.
Reject a mismatch, including a second binding that requires a different header.
Never change a shared profile or copy a native credential to satisfy another
binding. Keep the preview's restriction on binding the same native Source twice
in one Sandbox until the runtime can isolate those bindings.

[Independent placements](https://github.com/ai-openshell/openshell/issues/5963)
would let one stored credential serve bindings with different headers.
[Exact value checks](https://github.com/ai-openshell/openshell/issues/5964)
would restrict schemes and formats. Neither is a prerequisite for the 1.0
header check.

## Interface changes

### API

Call the current Static Bearer Template a Static Template in the Console and
documentation. Keep `static_bearer` as the existing API spelling for compatibility.
For new bindings, it identifies static enrollment and the permitted destinations.
The integration supplies the header. No new public field, operation or caller override.

### IAM

No changes.

### Database entities

No new entity. Save the header once on the binding in each new Agent revision.
Preserve the meaning of existing revisions, including any stricter format
checks. If a Driver cannot honor an older revision, require fresh admission
before deployment. Keep the existing Source and credential update lifecycle.

### Driver contracts

Use `CredentialPresentation` for
[`DeploymentCredentialBinding.projection.presentation`](../../../packages/contracts/src/credential-deployment.ts).
Model presets and Plugin slots supply the same type. Repository policy still
determines the allowed operations. Keep `CredentialInjectionPolicy.allowedRequests`
unchanged. TokenService needs no client formatting rules.

## Simplifications

A shared list of interchangeable headers would let the Agent choose which
header receives the secret. One header per binding makes that choice explicit
and lets every approved operation on the binding reuse it. No per-request
format declaration, scheme registry or separate credential per format is needed.

## Acceptance criteria

- Trace a reviewed model or Plugin header through the saved revision and
  installed runtime. Accept a case variant. Reject a missing or invalid name,
  a caller override and a binding the runtime cannot enforce.
- Exercise an Authorization binding and a compatible `x-api-key` binding.
  Verify the outgoing values. Confirm that neither placeholder releases its
  credential through the other header, an unapproved request or another
  request location. Check logs and responses for disclosure.
- Fetch with stock Git and publish an approved pull request with `gh` using
  one binding. Verify Basic substitution and the REST prefix. Withdraw
  publication and repeat the fetch. Reject an unapproved Git service.
- With native OpenShell custody, try to bind the same stored credential to
  an incompatible header. Verify refusal before launch and confirm the first
  binding still works after credential replacement. Check cleanup.
- Record the OCC commit, runtime and SDK versions, Gateway and supervisor image
  digests, real API and PostgreSQL flow, saved bindings, positive and negative
  request results and a real Agent workflow. Limit claims to the layers tested.
