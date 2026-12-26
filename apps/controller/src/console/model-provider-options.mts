import type { ModelProviderSettings } from "@openclaw-enterprise/contracts";

export function providerSupportsCodex(provider: Pick<ModelProviderSettings, "protocol">) {
  return provider.protocol === "openai-responses";
}
