---
status: Proposed
implementation_status: Implemented
author: stevenlee-oai
---

# RFC-20261110-selectable-agent-models · Select several models for an Agent

An Agent creator should be able to offer a small model for everyday use and a larger one for selected sessions. Let the creator check the models in one list and choose one default. Changing the default keeps the other checked models available. [RFC-0034](0034-reusable-model-providers/index.md) describes how an administrator publishes the list.

## Configuration and deployment

Use the [existing model configuration](../../docs/reference/harness-execution.md#native-runtime-selection). A second list on the Agent would leave the Console and edited Configuration with two sources of truth. Create Agent writes the default to `agents.defaults.model` and the selected models to the provider catalog and runtime policies. For multiple selections it includes their references in `agents.defaults.modelPolicy.allow`. Automatic fallback remains independent.

OCC checks that the selections share a provider and Harness. For a saved provider, OCC resolves the selected IDs against the current catalog when it creates an Agent revision. A missing model blocks deployment. Compute renders the resolved metadata and destination for the Harness. The Gateway uses this configuration for model discovery and session selection. The Credential Proxy checks where it can send the key. The inference server decides which models that key can use.

## Verification

[Create an Agent](../../docs/reference/console/create-and-deploy.md#create-an-agent) with two models. Change its default and check that the saved Configuration and native catalog retain both. Try an unknown ID and a conflicting destination and check that admission rejects each.

In an OpenShell lab, Dedicated Codex and Dedicated OpenClaw each executed a tool with an alternative model and returned to the default in a new session. The private server scripted model replies and verified the requested model IDs and tool results. This did not test a live inference backend.
