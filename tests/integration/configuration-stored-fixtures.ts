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
