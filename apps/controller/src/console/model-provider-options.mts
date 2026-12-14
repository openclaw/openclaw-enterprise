import type { ModelProviderModel, ModelProviderSettings } from "@openclaw-enterprise/contracts";

type Provider = Pick<ModelProviderSettings, "baseUrl" | "protocol" | "models">;

export function hasOpenClawMetadata(model: ModelProviderModel) {
  // The provider schema already validates the limits and all four costs when supplied.
  return model.contextWindow !== undefined && model.maxTokens !== undefined && !!model.cost;
}

export function providerSupportsCodex(provider: Provider) {
  return provider.protocol === "openai-responses";
}

export function providerSupportsOpenClaw(provider: Provider) {
  return new URL(provider.baseUrl).port === "" && provider.models.some(hasOpenClawMetadata);
}
