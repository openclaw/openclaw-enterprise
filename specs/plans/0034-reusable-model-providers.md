---
rfc: ../rfcs/0034-reusable-model-providers/index.md
---

# Reuse a model provider across Agents

- **ID** RFC-0034
- **Delivery status** In progress
- **Owner** stevenlee-oai
- **Source baseline** `d692486289`

## Delivery and verification

1. An Installation administrator saves an endpoint, API format and model catalog in [Model providers](../../docs/reference/drivers/kubernetes-compute/model-provider.md#saved-model-providers). Check that the Console previews the request and accepts a matching static Bearer Connection Template. Exercise catalog creation, updates, permissions and concurrent changes through the API with PostgreSQL.
2. An Agent creator selects a provider, a Harness, a Namespace Credential Source and a model in [Create Agent](../../docs/reference/console/create-and-deploy.md). Check that the browser offers only eligible keys and models. Test that admission rejects a key from a different Template, even when both Templates allow the same request.
3. OCC resolves the current provider for each deployment. Compute supplies the native model settings. The existing Source and Credential Proxy paths govern credential delivery. Deploy through both provisioning and the saved Agent workflow. Update a provider and check that only the next revision uses its new route.
4. Qualify a private inference endpoint separately. Check routing and credential injection with an enforcing Sandbox, then run a tool-using turn through the Harness. Admission and generated policy checks alone cannot establish reachability or tool execution.
5. For [credential-aware discovery](../rfcs/0034-reusable-model-providers/index.md#amendment-discover-models-with-the-selected-credential), exercise the provider editor and switch Sources in Create Agent. Test the API through OCC and TokenService with a controlled model endpoint. Verify the derived request path, caller authority and result filtering. Check both catalog modes through revision creation and confirm that the Agent's policy does not include the discovery request.
