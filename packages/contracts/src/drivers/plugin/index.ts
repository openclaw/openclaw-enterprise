import type { Driver } from "../index.ts";
import type { PluginDeploymentContract } from "./deployment.ts";
import type { InspectedPluginPackage, PluginConnectionRelease } from "./import-package.ts";
import type {
  Agent,
  AgentPluginCredentialSlot,
  ConnectionEndpoint,
  ConnectionTemplateVersion,
  CredentialSource,
  InstallationCapabilities,
  StoredCredentialSource,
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

/** Only metadata authorized for catalog discovery, never skill contents. */
export type PluginCatalogRelease = Pick<
  InspectedPluginPackage,
  "name" | "version" | "description" | "digest" | "mcpServers"
> & { readonly hasSkills: boolean };

export interface PluginDiscoveryDecision {
  readonly catalog: "default" | "combined" | "namespace";
  readonly unavailableReason?: "incompatible_login" | "credential_required" | "unsupported";
  readonly hostedCredential?: "api_key" | "codex_account";
  readonly incompatibleLogins?: readonly ("api_key" | "codex_account")[];
  readonly textSkillsOnly?: true;
  readonly policyCapabilities?: PluginPolicyCapabilities;
}

export interface PluginDriver extends Driver {
  readonly capability: "plugin";
  /** Harness family authorized to use this catalog. */
  readonly harnessId: "openclaw" | "codex";
  readonly policyCapabilities: PluginPolicyCapabilities;
  readonly describeDeployment?: PluginDeploymentContract["describeDeployment"];
  inspectPackage?(archive: Uint8Array, marketplaceEntry?: string): Promise<InspectedPluginPackage>;
  /** Exact native requests that need the dedicated Harness account for an enabled selection.
   * OCC binds them to the admitted account origin and executable under the Installation ceiling. */
  hostedAccountRequests?(
    plugins: PluginDesiredState,
  ): readonly (ConnectionEndpoint & { readonly method: "GET" | "POST" })[];
  /**
   * Matches only source metadata authorized by OCC. Template versions are keyed by Source ID;
   * OCC checks the original consent issuer and MCP resource before passing the current approved
   * destination ceiling. Source enrollment owns OAuth client validation. The Driver receives no
   * credential values.
   */
  readonly credentials?: {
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
      readonly supportsImportedPluginDelivery?: true;
      /** Plugin IDs for which OCC authorized every selected credential binding for staged delivery. */
      readonly stagedPluginIds?: ReadonlySet<string>;
    },
  ): void;
  listCatalog(context: PluginDriverContext): Promise<readonly PluginCatalogEntry[]>;
  /** Pre-Agent discovery defaults to requiring a transient credential. Results are not persisted. */
  readonly discoveryCredential?: "required" | "none";
  /** Return the picker capabilities for this Harness, or undefined for an unrelated catalog. */
  checkDiscovery?(context: {
    readonly harnessId: string;
    readonly source?: CredentialSource | undefined;
    readonly delivery?: InstallationCapabilities["dedicatedModelDelivery"];
  }): PluginDiscoveryDecision | undefined;
  /** Check a Source before OCC resolves its token. Return only nonsecret account metadata. */
  discoveryAccount?(
    source: CredentialSource,
  ): Omit<PluginDiscoveryAuthentication, "accessToken"> | undefined;
  discoverCatalog?(
    input: PluginDiscoveryAuthentication & { readonly cursor?: string; readonly q?: string },
    signal?: AbortSignal,
    /** Authorized by OCC separately from caller-supplied search and pagination. */
    namespace?: {
      readonly releases: readonly PluginCatalogRelease[];
      readonly namespaceOnly: boolean;
      readonly harnessId: string;
    },
  ): Promise<PluginCatalogPage>;
  getCatalogPlugin?(
    input: PluginDiscoveryAuthentication & {
      readonly pluginId: string;
      /** Raw names from OCC's qualified, authenticated MCP transport. */
      readonly discoveredMcpToolNames?: readonly string[];
      /** Namespace-owned release and declared server resolved by OCC for this request. */
      readonly release?: PluginCatalogRelease;
      readonly harnessId?: string;
      readonly slotId?: string;
    },
    signal?: AbortSignal,
  ): Promise<PluginCatalogEntry>;
}
