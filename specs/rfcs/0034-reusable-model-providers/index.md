---
status: Proposed
implementation_status: Partially implemented
author: stevenlee-oai
---

# RFC-0034 · Reusable model providers

[Implementation plan](../../plans/0034-reusable-model-providers.md) · [Proposed OAuth model credentials](oauth-model-credentials.md)

An admin should be able to set up an inference endpoint once and give several teams an **Internal vLLM** option in **Create Agent**. Today an Installation has one [default model provider](../0028-shared-model-provider.md), and each deployment can supply an [inline override](../0030-agent-harness-overrides.md). We propose replacing the per-Agent URL override with a saved Model Provider. The admin configures the endpoint and API format once. Agent creators select the provider by name.

## An admin sets up Internal vLLM

The admin enters the base URL, selects the API format, and lists the model IDs to offer. They can choose a default model and supply any metadata the Harness needs, such as context and output limits. In this example both models use OpenAI Responses.

For an API key, the admin selects or creates a [static Bearer Connection Template](../../../docs/reference/credential-sources/managed-static.md#custom-openai-compatible-endpoints). The Console uses the URL and format to show which request the admin is approving. A team saves its key once as a Namespace credential created from that template. The provider stores the template reference.

![Proposed provider setup with a default model and static API key template](provider-setup.png)

## An Agent creator reuses it

[PR #4544](https://github.com/openclaw/openclaw-enterprise/pull/4544) proposes entering a custom endpoint during Agent creation. With a saved provider, the creator first chooses **Internal vLLM** and a compatible **Harness**. Next they choose the authentication method and a saved credential, here **Research inference key**. The **Models offered by this provider** picker comes last. It lists the models the admin configured, with **qwen3-8b** selected by default. The inference endpoint decides whether the selected credential can use that model. A second Agent can reuse the key with permission. Another team can use its own key with the same provider.

![Create Agent mockup showing provider and Harness first, authentication and credential next, and Models offered by this provider last](agent-selection.png)

## Data model

The Installation can offer several providers. One Agent selects **Internal vLLM** and another selects **OpenAI**. Each Agent stores a provider reference. The Harness gets its routing configuration from the selected provider. At deployment, OCE checks the selected request against the current Connection Template. **Create Agent** can drop the **Authorized base URL** field.

| Record               | What it owns                                                                                                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Model Provider (new) | Stable ID, display name, inference base URL, API format, supported models, optional default model ID, and a Connection Template reference. Model IDs are local to the provider. Each entry owns its model metadata. |
| Connection Template  | An Installation administrator defines which destinations and operations may receive the key. Changing the allowed requests creates a new version.                                                                   |
| Namespace credential | A static Credential Source references the Template by ID. TokenService holds the key. Multiple Sources can use the same Template.                                                                                   |
| Agent draft          | A new provider reference selects the route. Agent Configuration selects the model ID, and the existing `harnessAuth` binding selects the Credential Source the Agent may use.                                       |
| Agent revision       | Records the admitted Template version and exact inference request. The proposed provider reference identifies the catalog entry. Recovery uses the saved revision.                                                  |

## Deploy through the existing revision flow

OpenClaw Control Plane resolves the provider reference into the existing [Harness provider settings](../../../docs/reference/drivers/kubernetes-compute/model-provider.md). Compute translates those settings into the native Codex or OpenClaw configuration. Admission checks the selected model against the provider catalog and the resolved route against the [credential binding](../../../docs/reference/credential-sources.md). For example, if an Agent switches from an internal endpoint to OpenAI but keeps a key approved only for the internal endpoint, admission refuses the deployment before either endpoint receives the key.

Enrolling a key delegates destination approval to the Installation administrator. If the admin adds a second inference host to the Template, an authorized deployer can select that host and reuse the key without enrolling it again. The Installation network ceiling must also permit the request. A running Agent keeps its saved route. To remove access, stop the Agent or withdraw the Source.

OpenShell 0.1.9 can inject the key into a matching plaintext request even when the configured URL uses HTTPS. This is a temporary transport limitation for custom endpoints. [OpenShell #6138](https://github.com/ai-openshell/openshell/pull/6138) proposes requiring TLS by default on credentialed HTTP routes. The exception remains until OCE ships and verifies that enforcement.

Verify the proposal by deploying two Agents with the same provider. Each should complete a turn in which the private model requests a tool, the Harness executes it, and the model responds to the result. Confirm that deployment to an unapproved host fails before it receives a key. Approve that host in the Template, check that the running Agent still uses its original route, then stop it and deploy to the new host with the same key.
