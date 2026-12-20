import type {
  Agent,
  AgentRevision,
  Configuration,
  DeploymentCredentialBinding,
  NetworkAccessPolicy,
  PluginDesiredState,
  SandboxNetworkGrant,
} from "./index.ts";

/** One Agent's saved selections, before any Driver renders the native configuration. */
export type AgentConfiguration = Pick<
  Agent,
  | "configurationId"
  | "backendId"
  | "executionMode"
  | "gatewayManagedMode"
  | "modelProviderId"
  | "harnessAuth"
  | "credentialSources"
  | "networkProxy"
  | "pluginDriver"
  | "plugins"
  | "pluginApprovers"
  | "repositoryAccess"
> & {
  readonly configurationGeneration: number;
  readonly values: Configuration["values"];
  readonly secretBindings?: Configuration["secretBindings"];
  readonly platformDrivers: readonly string[];
  readonly networkAdditions: readonly SandboxNetworkGrant[];
  readonly development: boolean;
  readonly harnessOverrides: Readonly<Record<string, unknown>>;
};

/** Identifies the selected Source without disclosing a credential or its private owner. */
export type ResolvedAgentCredentialBinding = Pick<
  DeploymentCredentialBinding,
  "bindingRef" | "projection" | "injectionPolicy"
> & {
  readonly sourceId: string;
  readonly sourceName: string;
};

/** Reviewable Driver inputs. Resolution alone does not authorize deployment. */
export interface ResolvedAgentConfiguration {
  readonly status: "resolved";
  readonly native: Configuration["values"];
  readonly harness: AgentRevision["harness"];
  readonly compute: Pick<AgentRevision["compute"], "id" | "implementation">;
  readonly sandboxDriverId?: string;
  readonly plugins?: PluginDesiredState;
  readonly networkAccessPolicy: NetworkAccessPolicy;
  readonly credentialBindings: readonly ResolvedAgentCredentialBinding[];
}

/** Native documents require Configuration read access when inspecting the editable draft. */
export interface AgentConfigurationReview {
  readonly agentId: string;
  readonly revisionId?: string;
  readonly reviewId?: string;
  readonly configuration: Omit<AgentConfiguration, "values"> & {
    readonly values?: Configuration["values"];
  };
  readonly resolvedConfiguration:
    | (Omit<ResolvedAgentConfiguration, "native"> & { readonly native?: Configuration["values"] })
    | { readonly status: "unavailable"; readonly reason: string };
}
