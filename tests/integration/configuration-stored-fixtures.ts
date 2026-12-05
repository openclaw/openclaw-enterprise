import type { ControllerApp } from "../../apps/controller/src/index.ts";
import type {
  Configuration,
  ConfigurationDriver,
  OpenClawConfigurationDocument,
} from "../../packages/contracts/src/index.ts";

export interface HttpResponse {
  status: number;
  body: unknown;
}

export interface ConfigurationStore extends Pick<ConfigurationDriver, "update"> {
  storedConfigurations(): Configuration[];
}

export interface StoredConfigurationContext {
  app: ControllerApp;
  collection: string;
  presets: string;
  configurationDriver: ConfigurationStore;
}

export interface StoredConfigurationAgent {
  configurationDriver: ConfigurationStore;
  configurationId: string;
  created: HttpResponse;
  item: string;
  agentPath: string;
  valid: OpenClawConfigurationDocument;
}

export type DeployRefusal = { message: string };

export interface SharedStoredConfigurationFixtures {
  runtimeSelected: OpenClawConfigurationDocument;
  writePastOcc(
    store: ConfigurationStore,
    configurationId: string,
    values: OpenClawConfigurationDocument,
  ): Promise<void>;
  updateSaved(
    context: StoredConfigurationContext,
    item: string,
    values: OpenClawConfigurationDocument,
    label?: string,
  ): Promise<HttpResponse>;
  assertRefused(response: HttpResponse, message: string, options?: { label?: string }): void;
  refusedAtSaveAndDeploy(
    context: StoredConfigurationContext,
    agent: StoredConfigurationAgent,
    values: OpenClawConfigurationDocument,
    message: string,
    deploy?: DeployRefusal,
  ): Promise<void>;
}
