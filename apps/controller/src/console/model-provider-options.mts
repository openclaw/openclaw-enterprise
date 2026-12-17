import type { ModelProviderModel, ModelProviderSettings } from "@openclaw-enterprise/contracts";

export function hasOpenClawMetadata(model: ModelProviderModel) {
  // The provider schema already validates the limits and all four costs when supplied.
  return model.contextWindow !== undefined && model.maxTokens !== undefined && !!model.cost;
}

export function providerSupportsCodex(provider: Pick<ModelProviderSettings, "protocol">) {
  return provider.protocol === "openai-responses";
}

export function providerSupportsOpenClaw(provider: Pick<ModelProviderSettings, "models">) {
  return provider.models.some(hasOpenClawMetadata);
}
