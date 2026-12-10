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
  DeploymentRequestMatch,
  Namespace,
  OpenClawConfigurationDocument,
  PluginApprovers,
  PluginCatalogEntry,
  PluginCatalogPage,
  PluginDesiredState,
  PluginPolicyCapabilities,
  PluginRevisionState,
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

type PluginUnavailableReason = "incompatible_login" | "credential_required" | "unsupported";

/** A readable catalog can contain plugins the Agent cannot run. */
export interface PluginCompatibility {
  readonly discoveryUnavailableReason?: PluginUnavailableReason;
  readonly deploymentUnavailableReason?: PluginUnavailableReason;
}

export interface PluginDriver extends Driver {
  readonly capability: "plugin";
  /** Harness family authorized to use this catalog. */
  readonly harnessId: "openclaw" | "codex";
  readonly policyCapabilities: PluginPolicyCapabilities;
  readonly describeDeployment?: PluginDeploymentContract["describeDeployment"];
  /** Admitted once and rechecked on revision replay, including disabled selections. */
  importedPluginDelivery?(
    selections: PluginDesiredState,
    harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
  ): PluginRevisionState["delivery"];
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
      readonly supportsImportedPluginDelivery?: true;
      /** Plugin IDs for which OCC authorized every selected credential binding for staged delivery. */
      readonly stagedPluginIds?: ReadonlySet<string>;
    },
  ): void;
  listCatalog(context: PluginDriverContext): Promise<readonly PluginCatalogEntry[]>;
  /** Pre-Agent discovery defaults to requiring a transient credential. Results are not persisted. */
  readonly discoveryCredential?: "required" | "none";
  /** The native catalog may also include authorized Namespace releases. */
  readonly catalogKind?: Exclude<PluginCatalogKind, "namespace">;
  /** Additional Harnesses that can install this Driver's Namespace releases. */
  readonly namespaceTargets?: readonly {
    readonly harnessId: PluginDriver["harnessId"];
    readonly textSkillsOnly: boolean;
    readonly policyCapabilities: PluginPolicyCapabilities;
  }[];
  /** Explain prerequisites before a draft has an attached Source. */
  readonly deploymentRequirement?: string;
  /** Assess the current Agent without resolving credentials or reading a catalog. */
  checkCompatibility?(context: {
    readonly harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>;
    readonly source?: CredentialSource | undefined;
    readonly delivery?: InstallationCapabilities["dedicatedModelDelivery"];
  }): PluginCompatibility;
  /** Check a Source before OCC resolves its token. Return only nonsecret account metadata. */
  discoveryAccount?(
    source: CredentialSource,
  ): Omit<PluginDiscoveryAuthentication, "accessToken"> | undefined;
  discoverCatalog?(
    input: PluginDiscoveryAuthentication & { readonly cursor?: string; readonly q?: string },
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
