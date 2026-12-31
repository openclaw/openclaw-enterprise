---
rfc: index.md
---

# Use an Anthropic API key with Dedicated OpenClaw

**Proposed amendment to [Credential Design 1.0](index.md).** An Agent creator
selects **Anthropic**, **Dedicated OpenClaw** and a Namespace Credential Source.
The Harness receives a placeholder. The Credential Proxy supplies the key on
the approved [Messages request](https://platform.claude.com/docs/en/api/messages/create).
This model binding needs neither development mode nor a Connection Template.

Today, [Create Agent](../../../apps/controller/src/console/agents/create.mts)
requires Embedded execution for Anthropic. That gives the combined Gateway
and Harness the actual key. Changing the picker alone would not work:
[Kubernetes Compute](../../../apps/controller/src/drivers/compute/kubernetes/index.ts)
expects an OpenAI catalog for Dedicated OpenClaw, and the
[OpenShell profile](../../../apps/controller/src/backends/openshell/backend.ts)
expects `Authorization`.

## Interface changes

### APIs

Add `anthropic` to the [static Source presets](../../../packages/contracts/src/model-providers.ts)
and advertise it in `modelCredentialSourcePresets` when the Installation can
deliver it. **Create Agent** and the Agent editor offer matching Sources.
If delivery is unavailable, explain why. Do not switch to Embedded or treat
an existing plain key as an Anthropic Source.

### IAM

No changes. OCC checks `credential_source:operate` on the selected Source.

### Database entities

No changes. Store `config.provider_preset: anthropic` on the static Source.

### Driver contracts

1. [ComputeDriver.resolveHarnessConfiguration](../../../packages/contracts/src/drivers/compute/index.ts)
   accepts the new preset for Dedicated OpenClaw. Kubernetes Compute checks
   that every selected model uses `anthropic-messages` at
   `https://api.anthropic.com`. The startup probe and worker use the same
   model catalog and `ANTHROPIC_API_KEY` placeholder. Reject conflicting
   routes, header overrides and direct delivery of this preset.
2. [OCC's model preset](../../../apps/controller/src/composition/model-credential-presets.ts)
   authorizes `POST api.anthropic.com:443/v1/messages` for the model binding.
   The Sandbox enforces network access. The Proxy substitutes the key in
   `x-api-key`, the header the [pinned OpenClaw client](https://github.com/openclaw/openclaw/blob/bdc11ab2ebbeea4013b458ac6cdb1190ffc416ca/packages/ai/src/providers/anthropic.ts#L221-L255)
   uses for API keys. Model discovery in OCC adds no Agent grant.
3. For OCC-held keys, the OpenShell Proxy creates the matching profile. For
   OpenShell-held keys, TokenService creates it at enrollment. Verify the
   [header](generic-credential-presentations.md#openshell-support) on attachment
   and rotation. Reject a preset change that would leave a stored profile with
   the wrong header. Never fall back to Bearer delivery.

## Simplifications

Use the [existing revision and delivery flow](index.md#make-a-credentialed-request).
The preset already specifies the destination and the header. Asking each
administrator to repeat the destination in a Template would not check how
the client sends the key. This change adds no saved Model Provider protocol,
endpoint override or new Proxy method. Explicit development deployments with
plain keys are unchanged. The [existing transport limits](../../../docs/reference/drivers/credential-proxy.md#limits)
still apply.

## Acceptance Criteria

1. Create and deploy an Agent through the Console without development mode.
   With each supported TokenService, verify that the Harness sees a placeholder,
   the Agent's OpenClaw Gateway receives no model key, and a streamed tool
   call completes through the Proxy.
2. Verify that a different path, method, host or header receives no key.
   Reject a mismatched Source or model before launch. Confirm that the OpenAI
   preset still uses `Authorization`.
3. Rotate the key, verify the next request uses the replacement, then withdraw
   the binding and confirm that new requests receive no key. Report scripted
   endpoint results separately from live Anthropic results.
