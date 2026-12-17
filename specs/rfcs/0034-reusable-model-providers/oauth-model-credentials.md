---
rfc: index.md
---

# Use a connected OAuth account for model inference

Amend [RFC-0034](index.md). Let an Agent creator select a saved OAuth account instead of
copying a short-lived access token into the API key field. TokenService already
[renews connected accounts](../../../docs/flows/connection-templates.md#5-renew-the-grant).
The missing step is to let a saved Model Provider use one as its model credential.

## What changes for an Agent creator?

1. An Installation administrator publishes a provider with its base URL, API format and
   models. They choose an Installation-wide Static Template as today, or a configured
   manual OAuth Template that approves the inference request.
2. For OAuth, the creator selects a connected account in the Agent's Namespace or uses
   [Connect account](../../../docs/reference/connection-templates.md#connect-an-account)
   to sign in. Two teams can select the same provider with different accounts. The
   provider stores neither account.
3. The creator selects models and deploys. For example, for a Chat Completions provider at
   `https://models.example.com/team`, Credential Proxy supplies the current bearer token
   only for the model binding's `POST /team/chat/completions`. An unrelated destination on
   the Template does not become an Agent permission.

[RFC-0034](index.md#data-model) describes a static Source for a saved provider.
[RFC-0027](../0027-agent-oauth-connections/index.md#non-goals) left model authentication
out of scope. This amendment lets the existing `harnessAuth` binding select a connected
account. It does not change MCP discovery Templates or direct startup credentials. The
first delivery path is Dedicated OpenClaw and Dedicated Codex on OpenShell. Codex uses
Responses. The
[existing OpenShell transport limitation](../../../docs/reference/drivers/credential-proxy.md#limits)
also applies here. Use synthetic credentials until the deployment can prevent token
injection on plaintext requests.

## How OCC admits the request

When saving the provider, check the exact inference POST against the current Template. For
OAuth, require the destination to list POST explicitly. This keeps
[Templates without methods](../../../docs/reference/connection-templates.md#create-a-template)
limited to Plugins instead of silently expanding their use. Show the resulting request
before save. At Agent selection and deployment, check the Source's Namespace, readiness,
TokenService owner and Template ID. For OAuth, also verify active consent. Reuse
[OCC's original and current Template checks](../../../packages/occ/src/agent-credential-access.ts).
A new issuer or token endpoint requires reconnection. A matching hostname alone cannot
authorize a different Template.

OCC checks the caller’s `operate` permission on the exact Source at selection and again at
deployment. At deployment, OCC also checks the Agent’s grant and saves the route, Source
reference, Template version and exact request in the revision. Keep network and injection
authorization separate. A later Template edit affects the next deployment. Token renewal
updates delivery without changing those rules. Withdrawal still detaches the binding.

If [model discovery](https://github.com/openclaw/openclaw-enterprise/pull/8836) is
enabled, authorize the same Source and recipient before listing models. OCC uses the
resolved access token for the provider’s approved model-list URL. Do not grant the Agent a
model-list request or make deployment depend on discovery.

## Interface changes

### APIs

Keep `connectionTemplateId`, `modelProviderId` and `harnessAuth.sourceId`. Allow the OAuth
selection in provider creation and updates, Agent drafts, provisioning and deployment. Use
the existing browser consent operations. Do not accept an inline key for an OAuth
Template.

### IAM

No changes. Selecting a provider grants no right to create or use a Source.

### Database entities

Replace the [static-only foreign key](../../../migrations/0151_model_providers.sql) with
one that still enforces Installation scope. Keep the Template ID and validate its current
settings in OCC. Do not store tokens on revisions.

### Driver contracts

Kubernetes Compute and OpenShell Sandbox must distinguish the admitted model login from
the way TokenService acquires a token:

| Model binding                    | Harness input                    | Account metadata |
| -------------------------------- | -------------------------------- | ---------------- |
| Custom endpoint, static or OAuth | `OPENAI_API_KEY` placeholder     | None             |
| Built-in Codex device login      | `CODEX_ACCESS_TOKEN` placeholder | Required         |
| Codex PAT                        | `CODEX_ACCESS_TOKEN` placeholder | None             |

[Compute](../../../apps/controller/src/drivers/compute/staged-codex-login.ts) and
[Sandbox](../../../apps/controller/src/drivers/sandbox/openshell/driver.ts) currently
infer a ChatGPT account from the OAuth Source type. For template-backed OAuth, Kubernetes
Compute must accept Dedicated OpenClaw and must not switch Codex to ChatGPT. Use the saved
model binding and Source snapshot together. Refuse inconsistent combinations. Keep the
[Worker's account check](../../../apps/controller/src/worker.ts). No new Driver methods,
issuer calls in Compute or separate renewal loop.

## Simplifications

Attaching a connected account as a tool credential does not configure the Harness login.
Reuse the model binding, browser consent, TokenService and Credential Proxy instead.

## Acceptance Criteria

1. Through the Console and OCC API backed by PostgreSQL, create a provider and deploy with
   an existing or newly connected Namespace account. Reject wrong-Template, revoked and
   unauthorized Sources before token delivery.
2. Against a controlled issuer and inference server, run a tool call before and after
   renewal without redeployment. Verify that the running Harness has only a placeholder,
   the server receives the new token and an adjacent path receives none. Exercise OpenClaw
   Chat Completions and Codex Responses.
3. Change the Template and check the next deployment. Withdraw the Source and verify loss
   of access. Retest static keys, PATs and device login, including refusal without
   required account metadata.

Proposed, not implemented or verified. Track delivery in the
[Model Provider plan](../../plans/0034-reusable-model-providers.md).
