---
rfc: index.md
---

# Use a connected OAuth account for model inference

[RFC-0034](index.md#data-model) assumes a static key. **Allow OAuth Connection Templates
too.** Teams can then share a Model Provider without sharing an account.

1. The Installation admin selects a
   [manual OAuth Template](../../../docs/reference/connection-templates.md#create-a-template)
   for the provider. Before saving, the Console shows the inference request, such as
   `POST /team/chat/completions`. OCC requires explicit approval for that POST.
2. The Agent creator selects or
   [connects an account](../../../docs/reference/connection-templates.md#connect-an-account)
   in the Agent’s Namespace.
3. Credential Proxy supplies the bearer token only for that inference request. TokenService
   [renews it](../../../docs/flows/connection-templates.md#5-renew-the-grant) without
   redeployment.

## Interface changes

### APIs

Reuse `connectionTemplateId`, `modelProviderId` and `harnessAuth.sourceId`. Reject inline
keys for OAuth. For optional
[model discovery](https://github.com/openclaw/openclaw-enterprise/pull/8836), OCC checks the
same Source and approved model-list URL without granting that request to the Agent.

### IAM

No changes. At selection and deployment, OCC checks `operate` on the exact Credential Source
and verifies its Namespace, readiness, TokenService owner and active consent. The Template ID
must match and
[the original and current versions](../../../packages/occ/src/agent-credential-access.ts)
must allow the request. A new issuer or token endpoint requires reconnection.

### Database entities

Keep [Installation scope](../../../migrations/0151_model_providers.sql) but drop the
static-only constraint. At deployment, OCC checks the Agent’s grant and saves the route,
Source reference, Template version and request in the Agent revision. Never store the token
there. Template edits apply on redeployment.

### Driver contracts

For Dedicated Agents on OpenShell,
[Kubernetes Compute](../../../apps/controller/src/drivers/compute/staged-codex-login.ts) and
[OpenShell Sandbox](../../../apps/controller/src/drivers/sandbox/openshell/driver.ts) must
use the model binding and Source snapshot together. OAuth alone does not imply ChatGPT login.
Reject mismatches.

| Login                            | Placeholder          | Account metadata |
| -------------------------------- | -------------------- | ---------------- |
| Custom endpoint, static or OAuth | `OPENAI_API_KEY`     | No               |
| Codex device login               | `CODEX_ACCESS_TOKEN` | Required         |
| Codex PAT                        | `CODEX_ACCESS_TOKEN` | No               |

## Simplifications

Reuse browser consent and the model binding. No new Driver methods, renewal loop or changes
to direct startup credentials. Network access and token injection remain separate decisions.

## Acceptance Criteria

See [verification and limits](../../plans/0034-reusable-model-providers.md#verification).
Use synthetic credentials until the deployment
[blocks plaintext injection](../../../docs/reference/drivers/credential-proxy.md#limits).

- Deploy with new and existing accounts through the Console and OCC API backed by PostgreSQL.
  Reject unauthorized, revoked or mismatched Sources before delivery.
- Run OpenClaw Chat Completions and Codex Responses tool calls across renewal without
  redeploying. Only the approved path receives the new token. The Harness sees a placeholder.
- Verify withdrawal stops access, redeployment applies Template edits, and static keys, PATs
  and device login retain their checks.
