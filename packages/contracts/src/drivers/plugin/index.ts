import type { Driver } from "../index.ts";
import type { PluginDeploymentContract } from "./deployment.ts";
import type {
  InspectedPluginPackage,
  PluginConnectionRelease,
  PluginReleaseSummary,
} from "./import-package.ts";
import type {
  Agent,
  AgentPluginCredentialSlot,
  ConnectionEndpoint,
  ConnectionTemplateVersion,
  CredentialSource,
  StoredCredentialSource,
  DeploymentRequestMatch,
  Namespace,
  OpenClawConfigurationDocument,
  PluginApprovers,
  PluginCatalogEntry,
  PluginCatalogPage,
  PluginDesiredState,
  PluginPolicyCapabilities,
  RevisionHarnessDescriptor,
} from "../../index.ts";

export interface PluginDriverContext {
  readonly namespace: Readonly<Namespace>;
  readonly agent: Readonly<Agent>;
  readonly harness: RevisionHarnessDescriptor;
  readonly configuration: Readonly<OpenClawConfigurationDocument>;
  readonly signal: AbortSignal;
}

export interface PluginDiscoveryAuthentication {
  readonly accessToken?: string;
  readonly accountId?: string;
  readonly isFedramp?: boolean;
}

export type PluginCatalogKind = "default" | "combined" | "namespace";

type PluginCatalogQuery = { readonly cursor?: string; readonly q?: string };

export interface PluginDriver extends Driver {
  readonly capability: "plugin";
  /** Default Harness for this Driver. */
  readonly harnessId: "openclaw" | "codex";
  readonly policyCapabilities: PluginPolicyCapabilities;
  readonly describeDeployment?: PluginDeploymentContract["describeDeployment"];
  inspectPackage?(archive: Uint8Array, marketplaceEntry?: string): Promise<InspectedPluginPackage>;
  /** Preview a fixed endpoint without connecting to it or granting access. */
  inspectMcpUrl?(url: string, displayName?: string): Promise<InspectedPluginPackage>;
  /** Resolve exact native requests for saved selections using OCC's authorized account search.
   * OCC binds the resulting requests to the admitted account origin and executable. */
  hostedAccountRequests?(
    plugins: PluginDesiredState,
    search: (query: PluginCatalogQuery) => Promise<PluginCatalogPage>,
  ): Promise<readonly (ConnectionEndpoint & { readonly method: "GET" | "POST" })[]>;
  /**
   * Matches only source metadata authorized by OCC. Template versions are keyed by Source ID;
   * OCC checks the original consent issuer and MCP resource before passing the current approved
   * destination ceiling. Source enrollment owns OAuth client validation. The Driver receives no
   * credential values.
   */
  readonly credentials?: {
    /** Requests eligible for credentials on a manual OAuth slot before sign-in. */
    credentialRequests?(
      pluginId: string,
      slotId: string,
    ): readonly DeploymentRequestMatch[] | undefined;
    choices(
      sources: readonly StoredCredentialSource[],
      templates?: ReadonlyMap<string, ConnectionTemplateVersion>,
      releases?: readonly PluginConnectionRelease[],
    ): readonly AgentPluginCredentialSlot[];
    /** Reports selected Source IDs before source or release validation. */
    selectedBindings(input: {
      readonly pluginId: string;
      readonly selection: PluginDesiredState[string];
    }): Readonly<Record<string, Readonly<Record<string, string>>>>;
    /** Return a reviewed endpoint for the slot. A null Source requests anonymous discovery. */
    mcpToolDiscovery?(
      pluginId: string,
      slotId: string,
      source: StoredCredentialSource | null,
      template?: ConnectionTemplateVersion,
      release?: PluginConnectionRelease,
    ): { readonly endpoint: string } | undefined;
    validate(
      selections: PluginDesiredState,
      sources: readonly StoredCredentialSource[],
      modelSourceId?: string,
      templates?: ReadonlyMap<string, ConnectionTemplateVersion>,
      releases?: Readonly<Record<string, PluginConnectionRelease>>,
      /** Saved discovery may authorize one imported server. Admission always checks all slots. */
      savedSlot?: string,
    ): void | Promise<void>;
  };
  /** Checks policy support without installing plugins or performing authenticated discovery. */
  validatePolicies(
    selections: PluginDesiredState,
    defaultApprovers?: PluginApprovers,
    releases?: Readonly<Record<string, InspectedPluginPackage>>,
    harnessId?: string,
  ): void;
  /**
   * Side-effect-free check of admitted selections against the Agent's Configuration values,
   * at Agent save, provisioning and deployment. Throws ConfigurationHarnessError, naming the setting but
   * never its value, for a combination the Driver's runtime cannot enforce.
   */
  validateAgentConfiguration?(
    selections: PluginDesiredState,
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): void;
  /** Refuses a selection the Agent's Harness and the Installation's Compute cannot deliver. */
  validatePlacement?(
    selections: PluginDesiredState,
    harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
    computeImplementation: string,
    credentialRuntime?: {
      readonly sandbox: string | undefined;
      readonly gateway: string | undefined;
      readonly supportsPluginFiles?: true;
      /** Plugin IDs for which OCC authorized every selected credential binding for staged delivery. */
      readonly stagedPluginIds?: ReadonlySet<string>;
    },
  ): void;
  listCatalog(context: PluginDriverContext): Promise<readonly PluginCatalogEntry[]>;
  /** Pre-Agent discovery defaults to requiring a transient credential. Results are not persisted. */
  readonly discoveryCredential?: "required" | "none";
  /** The native catalog may also include authorized Namespace releases. */
  readonly catalogKind?: Exclude<PluginCatalogKind, "namespace">;
  /** Scope discovery, selection and replay to components the Harness can run. */
  catalogForHarness?(harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>):
    | {
        readonly policyCapabilities: PluginPolicyCapabilities;
        /** IDs establish ownership. OCC supplies release metadata after the Namespace read check. */
        accepts(plugin: string | PluginReleaseSummary): boolean;
      }
    | undefined;
  /** Required for credentialed discovery. Qualify a Source before OCC resolves its token. */
  discoveryAccount?(
    source: CredentialSource,
  ): Omit<PluginDiscoveryAuthentication, "accessToken"> | undefined;
  discoverCatalog?(
    input: PluginDiscoveryAuthentication & PluginCatalogQuery,
    signal?: AbortSignal,
  ): Promise<PluginCatalogPage>;
  getCatalogPlugin?(
    input: PluginDiscoveryAuthentication & {
      readonly pluginId: string;
      /** Raw names from OCC's qualified, authenticated MCP transport. */
      readonly discoveredMcpToolNames?: readonly string[];
      /** Namespace-owned release and declared server resolved by OCC for this request. */
      readonly release?: PluginConnectionRelease;
      readonly slotId?: string;
    },
    signal?: AbortSignal,
  ): Promise<PluginCatalogEntry>;
}
