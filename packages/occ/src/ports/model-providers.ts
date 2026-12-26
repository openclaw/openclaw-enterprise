import type { ModelProvider } from "@openclaw-enterprise/contracts";

export interface ModelProviderReadRepository {
  findModelProvider(id: string): Promise<Readonly<ModelProvider> | undefined>;
  listModelProviders(): Promise<readonly Readonly<ModelProvider>[]>;
}

export interface ModelProviderRepository extends ModelProviderReadRepository {
  createModelProvider(provider: ModelProvider): Promise<void>;
  lockModelProvider(id: string): Promise<Readonly<ModelProvider> | undefined>;
  updateModelProvider(provider: ModelProvider): Promise<void>;
}
