import { inspectPluginPackage } from "./import-package.ts";
import { validateImportedSkillSize } from "./imported-skill-size.ts";
import { describeManagedDeployment, describeImportedDeployment } from "./managed-deployment.ts";
import { requireManagedCredentialRuntime } from "./managed-runtime.ts";
import {
  importedPluginDigest,
  isCodexImportedPluginSelection,
  isImportedPluginSelectionSet,
  isTextOnlyPluginRelease,
  SOURCE_PROVIDER_PRESET_CONFIG_KEY,
  startupCodexLogin,
  type CredentialSource,
  type InspectedPluginPackage,
  type PluginCatalogRelease,
  type PluginDiscoveryDecision,
  type ErrorDetail,
} from "@openclaw-enterprise/contracts";
import {
  CODEX_PLUGIN_DRIVER_IMPLEMENTATION,
  OPENCLAW_PLUGIN_DRIVER_IMPLEMENTATION,
  requireConfiguration,
  ConfigurationValidationError,
} from "@openclaw-enterprise/contracts";
import {
  managedCliCredentialBindings,
  managedInstalls,
  managedPluginCredentials,
  resolveImportedMcpSelections,
  importedSlot,
  managedMcpCredentialBindings,
  deployableManagedMcpToolNames,
} from "./managed-catalog.ts";
import { asRecord, deepFreeze, immutableCopy } from "@openclaw-enterprise/utils";
import {
  type JSONSchema,
  type RevisionHarnessDescriptor,
  type PluginCatalogEntry,
  type PluginCatalogPage,
  type PluginDiscoveryAuthentication,
  type PluginDriver,
  type PluginDesiredState,
  type PluginDeploymentContract,
  type PluginApprovers,
  type PluginPolicyCapabilities,
  type PluginDriverContext,
  type PluginDriverIdentity,
  type OpenClawConfigurationDocument,
} from "@openclaw-enterprise/contracts";
import {
  ConfigurationHarnessError,
  NotImplementedError,
  PluginDiscoveryError,
  PluginPolicyValidationError,
  resolveConfiguredHarnessId,
  ScopeViolationError,
} from "@openclaw-enterprise/occ";
import {
  describeNativeOpenClawDeployment,
  hasAliasedSelections,
  openClawCatalogEntries,
  openClawManagedPluginIds,
  validatePolicies,
  type CodexPluginCatalogReader,
} from "./runtime-translator.ts";
import { NativeCodexPluginCatalogReader } from "./stdio-catalog-reader.ts";
import {
  CODEX_HOSTED_PLUGIN_API,
  discoverHostedPlugins,
  getHostedPlugin,
} from "./hosted-catalog.ts";
import { deniedOpenClawSelection, openClawToolDenialMessage } from "./openclaw-tool-denial.ts";
import {
  openClawPluginSettingConflict,
  openClawPluginSettingMessage,
} from "./openclaw-plugin-settings.ts";
import { validateCodexAutomaticReviewerPolicy } from "../../gateway/codex-approval-policy.ts";

type ConfigurationRecord = Readonly<Record<string, unknown>>;

interface PluginDriverSelection {
  readonly id?: string;
  readonly implementation?: string;
}

type BundledCatalogEntry = PluginCatalogEntry;
type DiscoveryContext = Parameters<NonNullable<PluginDriver["checkDiscovery"]>>[0];

export class PluginValidationError extends ScopeViolationError {}

// Whether the Configuration's models select the OpenClaw Harness. A model policy no deployment
// accepts is the Configuration's own refusal, named by the rules that check it.
function openClawHarnessConfiguration(
  configuration: Readonly<OpenClawConfigurationDocument>,
): boolean {
  try {
    return resolveConfiguredHarnessId(configuration) === "openclaw";
  } catch (error) {
    if (error instanceof ConfigurationHarnessError) {
      return false;
    }
    throw error;
  }
}

const OCC_DRIVER_ID = "occ-plugin";
const OCC_IMPLEMENTATION = OPENCLAW_PLUGIN_DRIVER_IMPLEMENTATION;
const CODEX_DRIVER_ID = "codex-plugin";
const CODEX_IMPLEMENTATION = CODEX_PLUGIN_DRIVER_IMPLEMENTATION;

const EMPTY_CONFIGURATION_SCHEMA: JSONSchema = deepFreeze({
  type: "object",
  additionalProperties: false,
  properties: {},
});

const CODEX_CONFIGURATION_SCHEMA: JSONSchema = deepFreeze({
  type: "object",
  additionalProperties: false,
  properties: {
    catalogSource: { type: "string", enum: ["hosted", "openai-curated"] },
    codexExecutable: { type: "string", minLength: 1 },
    codexHome: { type: "string", minLength: 1 },
    requestTimeoutMs: { type: "integer", minimum: 1, maximum: 60_000 },
  },
});

const CODEX_POLICY_SCHEMA: JSONSchema = deepFreeze({
  type: "object",
  additionalProperties: false,
  properties: {
    destructiveEnabled: {
      type: "boolean",
      title: "Destructive tools",
      description:
        "Whether destructive tools are enabled by default. Explicit tool enablement overrides this default. Leave toolDefaults.enabled unset when using this setting.",
    },
  },
});

const OCC_CATALOG: readonly BundledCatalogEntry[] = deepFreeze(openClawCatalogEntries());

// Entries use recorded marketplace identities; account access and tools remain unknown.
// Concrete apps and native component support are rechecked during deployment.
const OPENAI_CURATED_CATALOG: readonly BundledCatalogEntry[] = deepFreeze([
  {
    id: "codex-plugin:linear@openai-curated-remote",
    remoteId: "plugin_asdk_app_69a089a326dc8191b32a3f2553f5be2c",
    name: "Linear",
    description: "Plan and build products",
    websiteUrl: "https://linear.app/",
    privacyPolicyUrl: "https://linear.app/privacy",
    termsOfServiceUrl: "https://linear.app/terms",
    selectableWithoutTools: true,
    tools: null,
  },
  {
    id: "codex-plugin:slack@openai-curated-remote",
    remoteId: "plugin_asdk_app_69a1d78e929881919bba0dbda1f6436d",
    name: "Slack",
    description: "Read and manage Slack",
    websiteUrl: "https://slack.com/",
    privacyPolicyUrl: "https://slack.com/privacy-policy",
    termsOfServiceUrl: "https://slack.com/terms-of-service/user",
    selectableWithoutTools: true,
    tools: null,
  },
  {
    id: "codex-plugin:github@openai-curated-remote",
    remoteId: "plugin_connector_1p_1a69035c238881919c4190932b2df699",
    name: "GitHub",
    description: "Triage PRs, issues, CI, and publish flows",
    websiteUrl: "https://github.com/",
    privacyPolicyUrl:
      "https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement",
    termsOfServiceUrl:
      "https://docs.github.com/en/site-policy/github-terms/github-terms-of-service",
    selectableWithoutTools: true,
    tools: null,
  },
  {
    id: "codex-plugin:notion@openai-curated-remote",
    remoteId: "plugin_asdk_app_69c18c28f1188191bf5b8445c4ab0a2e",
    name: "Notion",
    description: "Notion docs and workflows",
    websiteUrl: "https://www.notion.so/",
    privacyPolicyUrl: "https://www.notion.com/help/privacy",
    termsOfServiceUrl: "https://www.notion.so/legal/terms-of-use",
    selectableWithoutTools: true,
    tools: null,
  },
  {
    id: "codex-plugin:figma@openai-curated-remote",
    remoteId: "plugin_connector_68df038e0ba48191908c8434991bbac2",
    name: "Figma",
    description: "Create designs, ship to code",
    websiteUrl: "https://www.figma.com",
    privacyPolicyUrl: "https://www.figma.com/legal/privacy/",
    termsOfServiceUrl: "https://www.figma.com/legal/tos/",
    selectableWithoutTools: true,
    tools: null,
  },
  {
    id: "codex-plugin:canva@openai-curated-remote",
    remoteId: "plugin_connector_68df33b1a2d081918778431a9cfca8ba",
    name: "Canva",
    description: "Create, review, edit designs",
    websiteUrl: "https://www.canva.com",
    privacyPolicyUrl: "https://www.canva.com/policies/privacy-policy/",
    termsOfServiceUrl: "https://www.canva.com/policies/terms-of-use/",
    selectableWithoutTools: true,
    tools: null,
  },
  {
    id: "codex-plugin:datadog@openai-curated-remote",
    remoteId: "plugin_asdk_app_69e8c7f174a08191a28b6da96c8062c4",
    name: "Datadog",
    description: "Query and visualize data",
    websiteUrl: "https://www.datadoghq.com",
    privacyPolicyUrl: "https://www.datadoghq.com/legal/privacy/",
    termsOfServiceUrl: "https://www.datadoghq.com/legal/terms/2024-10-25/",
    selectableWithoutTools: true,
    tools: null,
  },
  {
    id: "codex-plugin:sentry@openai-curated-remote",
    remoteId: "plugins~Plugin_051b067fbd20819195157b75a34efe0a",
    name: "Sentry",
    description: "Inspect recent Sentry issues and events",
    websiteUrl: "https://sentry.io/",
    privacyPolicyUrl: "https://sentry.io/privacy/",
    termsOfServiceUrl: "https://sentry.io/terms/",
    available: false,
    unavailableReason: "The recorded plugin release has no concrete hosted app supported by OCE.",
    tools: null,
  },
  {
    id: "codex-plugin:app-69312da8e4dc81919370cb86fd172b6c@openai-curated-remote",
    remoteId: "plugin_asdk_app_69312da8e4dc81919370cb86fd172b6c",
    name: "Adobe",
    description: "Design, combine, and edit",
    websiteUrl: "https://www.adobe.com",
    privacyPolicyUrl: "https://www.adobe.com/privacy/policy.html",
    termsOfServiceUrl: "https://www.adobe.com/legal/terms.html",
    selectableWithoutTools: true,
    tools: null,
  },
  {
    id: "codex-plugin:app-68e01e8c1c2081918b4567a0b959d3ff@openai-curated-remote",
    remoteId: "plugin_asdk_app_68e01e8c1c2081918b4567a0b959d3ff",
    name: "Coursera Learning",
    description: "Learn and practice skills",
    websiteUrl: "https://www.coursera.org",
    privacyPolicyUrl: "https://www.coursera.org/about/privacy",
    termsOfServiceUrl: "https://www.coursera.org/about/terms",
    selectableWithoutTools: true,
    tools: null,
  },
  {
    id: "codex-plugin:google-contacts@openai-curated-remote",
    remoteId: "plugin_connector_1p_c97194162860819190a6f840a61b9889",
    name: "Google Contacts",
    description: "Reference saved contact details",
    websiteUrl: "https://contacts.google.com",
    privacyPolicyUrl: "https://policies.google.com/privacy",
    termsOfServiceUrl: "https://policies.google.com/terms",
    selectableWithoutTools: true,
    tools: null,
  },
]);
const CURATED_SETUP = deepFreeze({
  message:
    "This catalog does not verify workspace access, app connections, or tool availability. Configure the Agent's credentials and app access before deployment.",
  links: [
    { label: "Manage workspace plugins", url: "https://chatgpt.com/admin/plugins?catalog=GLOBAL" },
    {
      label: "OCE plugin setup",
      url: "https://github.com/openclaw/openclaw-enterprise/blob/main/docs/reference/drivers/plugin-bundled.md#selection-and-catalogs",
    },
  ],
});

function requiredString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PluginValidationError(`${path} must be a nonempty string.`);
  }
  return value;
}

function validateCodexConfiguration(configuration: unknown): {
  catalogSource: "hosted" | "openai-curated";
  reader: ConstructorParameters<typeof NativeCodexPluginCatalogReader>[0] | undefined;
} {
  const value = asRecord(configuration);
  if (value === undefined) {
    throw new PluginValidationError("Codex Plugin Driver configuration must be one object.");
  }
  const keys = Object.keys(value);
  for (const key of keys) {
    if (!["catalogSource", "codexExecutable", "codexHome", "requestTimeoutMs"].includes(key)) {
      throw new PluginValidationError(`Codex Plugin Driver configuration.${key} is unsupported.`);
    }
  }
  const catalogSource = value.catalogSource === undefined ? "hosted" : value.catalogSource;
  if (catalogSource !== "hosted" && catalogSource !== "openai-curated") {
    throw new PluginValidationError("catalogSource must be hosted or openai-curated.");
  }
  if (
    value.codexExecutable === undefined &&
    value.codexHome === undefined &&
    value.requestTimeoutMs === undefined
  ) {
    return { catalogSource, reader: undefined };
  }
  for (const field of ["codexExecutable", "codexHome"] as const) {
    if (value[field] === undefined) {
      throw new ConfigurationValidationError([
        {
          path: `/${field}`,
          code: "REQUIRED",
          message: "This field is required for a configured native catalog reader.",
        },
      ]);
    }
  }
  const codexExecutable = requiredString(value.codexExecutable, "codexExecutable");
  const codexHome = requiredString(value.codexHome, "codexHome");
  const requestTimeoutMs = value.requestTimeoutMs;
  if (
    requestTimeoutMs !== undefined &&
    (!Number.isSafeInteger(requestTimeoutMs) ||
      (requestTimeoutMs as number) < 1 ||
      (requestTimeoutMs as number) > 60_000)
  ) {
    throw new PluginValidationError("requestTimeoutMs must be between 1 and 60000.");
  }
  return {
    catalogSource,
    reader: {
      codexExecutable,
      codexHome,
      ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs: requestTimeoutMs as number }),
    },
  };
}

function sameDriver(left: PluginDriverIdentity, right: PluginDriverIdentity): boolean {
  return left.id === right.id && left.implementation === right.implementation;
}

function ensureHarness(
  context: PluginDriverContext,
  harnessId: string,
  mode: "embedded" | "dedicated",
): void {
  if (context.harness.id !== harnessId || context.harness.mode !== mode) {
    throw notImplemented(
      "plugin-harness-mismatch",
      "The selected Plugin Driver does not match the Harness.",
    );
  }
}

function notImplemented(operation: string, message: string): NotImplementedError {
  return new NotImplementedError(operation, message);
}

class BundledPluginDriverBase {
  readonly capability = "plugin" as const;
  readonly id: string;
  readonly implementation: string;

  protected constructor(selection: PluginDriverSelection, defaults: PluginDriverIdentity) {
    this.id = requiredString(selection.id ?? defaults.id, "Plugin Driver ID");
    this.implementation = selection.implementation ?? defaults.implementation;
    if (!sameDriver(this, defaults)) {
      throw new PluginValidationError("Unsupported bundled Plugin Driver identity.");
    }
  }

  protected validate(
    kind: "codex" | "openclaw",
    selections: PluginDesiredState,
    defaultApprovers?: PluginApprovers,
  ): void {
    try {
      validatePolicies(kind, selections, defaultApprovers);
    } catch (error) {
      const field =
        error instanceof Error && "policyField" in error ? error.policyField : undefined;
      if (field === "pluginId") {
        const pluginId =
          error instanceof Error && "pluginId" in error && typeof error.pluginId === "string"
            ? error.pluginId
            : undefined;
        throw new PluginPolicyValidationError("unknownPlugin", this.id, pluginId);
      }
      throw new PluginPolicyValidationError(
        field === "toolDefaults.reviewer" ||
          field === "tools[id].reviewer" ||
          field === "conflictingEnablementDefaults"
          ? field
          : undefined,
      );
    }
    // Admission-only, like the Codex approvers check: revisions admitted before this
    // check keep rendering unchanged. An Agent or in-flight provisioning record that
    // holds both keys is refused at its next create replay, update, deploy, or resume.
    if (hasAliasedSelections(kind, selections)) {
      throw new PluginPolicyValidationError("aliasedPlugin");
    }
  }

  protected catalog(catalog: readonly BundledCatalogEntry[]): readonly PluginCatalogEntry[] {
    return immutableCopy(catalog) as readonly PluginCatalogEntry[];
  }
}

function splitOpenClawSelections(selections: PluginDesiredState) {
  const managed = managedInstalls.filter(({ id }) => Object.hasOwn(selections, id));
  const native = { ...selections };
  for (const { id } of managed) {
    delete native[id];
  }
  const imported = Object.keys(native).filter((id) => importedPluginDigest(id));
  for (const id of imported) {
    delete native[id];
  }
  return { managed, native, imported };
}

function importedCatalogEntry(
  release: PluginCatalogRelease,
  harnessId?: string,
): PluginCatalogEntry {
  return {
    id: `occ-import:${release.digest}`,
    ...(release.mcpServers.length === 0 && { policyScope: "enablement_only" as const }),
    name: [release.name, release.version, `(${release.digest.slice(0, 12)})`]
      .filter(Boolean)
      .join(" "),
    ...(release.description === undefined ? {} : { description: release.description }),
    selectableWithoutTools: harnessId !== "codex" || release.hasSkills,
    tools: [],
  };
}

function codexAccount(
  source: CredentialSource,
): Omit<PluginDiscoveryAuthentication, "accessToken"> | undefined {
  if (source.state !== "ready" || source.connectionTemplateId !== undefined) {
    return undefined;
  }
  if (
    source.type === "static" &&
    source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY] === "codex-pat"
  ) {
    // The hosted catalog derives PAT account identity from the issuer.
    return {};
  }
  if (
    source.type === "oauth2-refresh-token" &&
    source.consent.kind === "builtin_codex" &&
    source.consent.revocationRequestedBy === undefined &&
    source.consent.revokedAt === undefined
  ) {
    const { accountId, isFedramp } = source.consent.account;
    return { accountId, isFedramp };
  }
}

function codexLogin({
  source,
  delivery,
}: DiscoveryContext): PluginDiscoveryDecision["hostedCredential"] {
  if (source?.state !== "ready") {
    return undefined;
  }
  if (codexAccount(source)) {
    return "codex_account";
  }
  if (delivery === "direct" || delivery === "interceptor") {
    return startupCodexLogin(source, delivery) === "api_key" ? "api_key" : undefined;
  }
  return source.type === "static" &&
    source.connectionTemplateId === undefined &&
    source.config[SOURCE_PROVIDER_PRESET_CONFIG_KEY] === "openai"
    ? "api_key"
    : undefined;
}

export class OCCPluginDriver extends BundledPluginDriverBase implements PluginDriver {
  readonly harnessId = "openclaw" as const;
  readonly inspectPackage = inspectPluginPackage;
  readonly discoveryCredential = "none" as const;
  readonly credentials = managedPluginCredentials(this);

  async describeDeployment(input: Parameters<PluginDeploymentContract["describeDeployment"]>[0]) {
    if (input.plugin.catalog !== "driver") {
      throw new ConfigurationHarnessError(
        "OpenClaw deployment requires a Driver catalog selection.",
      );
    }
    if (importedPluginDigest(input.plugin.pluginId)) {
      return describeImportedDeployment(input);
    }
    const install = managedInstalls.find(({ id }) => id === input.plugin.pluginId);
    return install
      ? describeManagedDeployment(install, input)
      : describeNativeOpenClawDeployment(input);
  }

  static readonly configurationSchema = EMPTY_CONFIGURATION_SCHEMA;
  readonly policyCapabilities: PluginPolicyCapabilities = deepFreeze({
    policyScopeByPlugin: Object.fromEntries(
      managedInstalls.map((pkg) => [pkg.id, pkg.policyScope]),
    ),
    approvers: { agent: true, plugin: true, tools: true },
    toolDefaults: { enabled: true, approval: ["provider_default", "none"], reviewer: [] },
    tools: { enabled: true, approval: ["provider_default", "none"], reviewer: [] },
    driverPolicySchema: EMPTY_CONFIGURATION_SCHEMA,
  });

  validatePolicies(
    selections: PluginDesiredState,
    defaultApprovers?: PluginApprovers,
    releases?: Readonly<Record<string, InspectedPluginPackage>>,
    harnessId?: string,
  ): void {
    const { managed, native, imported } = splitOpenClawSelections(selections);
    if (harnessId === "codex" && !isImportedPluginSelectionSet(selections)) {
      throw new ConfigurationHarnessError(
        "Remove native plugins and per-tool approval overrides. For each Codex MCP server, select at least one tool and choose either a Source or explicit public access.",
      );
    }
    const skillNames = new Set(
      managed.flatMap((install) =>
        selections[install.id]!.enabled && install.kind === "cli" ? [install.skill] : [],
      ),
    );
    for (const id of imported) {
      const selection = selections[id]!;
      const release = releases?.[id];
      if (harnessId === "codex") {
        if (!release || !isTextOnlyPluginRelease(release)) {
          throw new ConfigurationHarnessError(
            "Codex requires a published release with remote MCP servers or text-only skills.",
          );
        }
        if (
          selection.enabled &&
          !release.skills.length &&
          !Object.keys(asRecord(selection.driverPolicy?.servers) ?? {}).length
        ) {
          throw new ConfigurationHarnessError(
            "Connect at least one server for an MCP-only Codex plugin.",
          );
        }
      }
      if (
        typeof selection.enabled !== "boolean" ||
        Object.keys(selection).some((key) => key !== "enabled" && key !== "driverPolicy")
      ) {
        throw new ConfigurationHarnessError(
          "An imported release supports enablement and reviewed MCP server bindings.",
        );
      }
      if (selection.enabled) {
        for (const { name } of release?.skills ?? []) {
          if (skillNames.has(name)) {
            throw new ConfigurationHarnessError(
              `Two enabled plugins provide the skill "${name}". Select one of them.`,
            );
          }
          skillNames.add(name);
        }
      }
    }
    validateImportedSkillSize(
      imported.flatMap((id) => (selections[id]!.enabled ? (releases?.[id]?.skills ?? []) : [])),
    );
    this.validate("openclaw", native, defaultApprovers);
    for (const pkg of managed) {
      const policy = selections[pkg.id]!;
      if (
        typeof policy.enabled !== "boolean" ||
        Object.keys(policy).some(
          (key) =>
            key !== "enabled" && key !== "driverPolicy" && !(pkg.kind === "mcp" && key === "tools"),
        ) ||
        (pkg.kind === "mcp" && policy.tools !== undefined && policy.driverPolicy === undefined)
      ) {
        throw new ConfigurationHarnessError(
          pkg.kind === "mcp"
            ? `The ${pkg.entry.name} package supports enablement, a credential slot, and per-tool human approval.`
            : `The ${pkg.entry.name} package supports enablement and an optional credential slot.`,
        );
      }
    }
    managedCliCredentialBindings(selections);
    if (imported.length) {
      resolveImportedMcpSelections(selections, releases ?? {});
    } else {
      managedMcpCredentialBindings(selections);
    }
  }

  static validateConfiguration(): readonly ErrorDetail[] {
    return [];
  }

  constructor(configuration: ConfigurationRecord = {}, selection: PluginDriverSelection = {}) {
    requireConfiguration(OCCPluginDriver, configuration);
    super(selection, { id: OCC_DRIVER_ID, implementation: OCC_IMPLEMENTATION });
  }

  async listCatalog(context: PluginDriverContext): Promise<readonly PluginCatalogEntry[]> {
    const packages = managedInstalls.filter(
      ({ placement }) =>
        context.harness.id === placement.harnessId && context.harness.mode === placement.mode,
    );
    if (packages.length > 0) {
      return this.catalog(packages.map((pkg) => pkg.entry));
    }
    ensureHarness(context, this.harnessId, "embedded");
    return this.catalog(OCC_CATALOG);
  }

  checkDiscovery(context: DiscoveryContext): PluginDiscoveryDecision | undefined {
    if (context.harnessId === this.harnessId) {
      return { catalog: "combined" };
    }
    if (context.harnessId !== "codex") {
      return undefined;
    }
    // Native Codex plugins support a tool allowlist but no per-tool approval overrides.
    const noOverrides = { enabled: false, approval: [], reviewer: [] };
    const hostedCredential = codexLogin(context);
    return {
      catalog: "namespace",
      textSkillsOnly: true,
      ...(hostedCredential && { hostedCredential }),
      policyCapabilities: {
        approvers: { agent: true, plugin: false, tools: false },
        toolDefaults: noOverrides,
        tools: noOverrides,
        driverPolicySchema: this.policyCapabilities.driverPolicySchema,
      },
    };
  }

  async discoverCatalog(
    input: PluginDiscoveryAuthentication & { readonly cursor?: string; readonly q?: string },
    _signal?: AbortSignal,
    namespace?: {
      readonly releases: readonly PluginCatalogRelease[];
      readonly namespaceOnly: boolean;
      readonly harnessId: string;
    },
  ): Promise<PluginCatalogPage> {
    if (input.cursor) {
      return { plugins: [], nextCursor: null };
    }
    const q = input.q?.toLowerCase() ?? "";
    const bundled = namespace?.namespaceOnly ? [] : managedInstalls.map((pkg) => pkg.entry);
    const imported =
      namespace?.releases.map((release) => importedCatalogEntry(release, namespace.harnessId)) ??
      [];
    const plugins = [...bundled, ...imported].filter(({ id, name, description }) =>
      [id, name, description ?? ""].some((value) => value.toLowerCase().includes(q)),
    );
    return { plugins: this.catalog(plugins), nextCursor: null };
  }

  async getCatalogPlugin(input: {
    readonly pluginId: string;
    readonly discoveredMcpToolNames?: readonly string[];
    readonly release?: PluginCatalogRelease;
    readonly harnessId?: string;
    readonly slotId?: string;
  }): Promise<PluginCatalogEntry> {
    if (importedPluginDigest(input.pluginId)) {
      if (
        input.release &&
        input.pluginId === `occ-import:${input.release.digest}` &&
        input.slotId === undefined &&
        input.discoveredMcpToolNames === undefined
      ) {
        return importedCatalogEntry(input.release, input.harnessId);
      }
      const install = importedSlot(input.pluginId, input.slotId ?? "", input.release);
      if (!install || !input.release) {
        throw new PluginPolicyValidationError("unknownPlugin", this.id, input.pluginId);
      }
      const names = deployableManagedMcpToolNames(install, input.discoveredMcpToolNames ?? []);
      return {
        id: input.pluginId,
        name: input.release.name,
        selectableWithoutTools: input.harnessId !== "codex" || input.release.hasSkills,
        tools: [...names].map((name) => ({ id: name, name, ownerId: input.pluginId })),
      };
    }
    const pkg = managedInstalls.find(({ id }) => id === input.pluginId);
    if (!pkg) {
      // An unknown ID is the caller's error (finding 2790); name the versioned package ID
      // when the caller left out the version and exactly one package matches.
      const versioned = managedInstalls.filter(({ id }) => id.startsWith(`${input.pluginId}@`));
      throw new PluginPolicyValidationError(
        "unknownPlugin",
        this.id,
        input.pluginId,
        versioned.length === 1 ? versioned[0]!.id : undefined,
      );
    }
    if (input.discoveredMcpToolNames !== undefined) {
      if (pkg.kind !== "mcp") {
        throw new ConfigurationHarnessError(
          "Only a managed MCP Plugin can describe discovered tools.",
        );
      }
      const names = deployableManagedMcpToolNames(pkg, input.discoveredMcpToolNames);
      return this.catalog([
        {
          ...pkg.entry,
          tools: [...names].map((name) => ({ id: name, name, ownerId: pkg.id })),
        },
      ])[0]!;
    }
    return this.catalog([pkg.entry])[0]!;
  }

  validatePlacement(
    selections: PluginDesiredState,
    harness: Readonly<Pick<RevisionHarnessDescriptor, "id" | "mode">>,
    computeImplementation: string,
    credentialRuntime?: {
      readonly sandbox: string | undefined;
      readonly gateway: string | undefined;
      readonly supportsImportedPluginDelivery?: true;
      readonly stagedPluginIds?: ReadonlySet<string>;
    },
  ): void {
    const { managed, native, imported } = splitOpenClawSelections(selections);
    if (
      imported.length &&
      ((harness.id !== "openclaw" && !isCodexImportedPluginSelection(this, harness, selections)) ||
        harness.mode !== "dedicated" ||
        !credentialRuntime?.supportsImportedPluginDelivery)
    ) {
      throw new ConfigurationHarnessError(
        "Use a dedicated OpenClaw or Codex Agent on Compute that supports imported plugins.",
      );
    }
    const [nativeId] = Object.keys(native);
    if ((managed.length > 0 || imported.length > 0) && nativeId !== undefined) {
      const names = [...managed.map(({ entry }) => entry.name), ...imported].join(", ");
      throw new ConfigurationHarnessError(
        `Select ${nativeId} on an embedded OpenClaw Agent. Use a dedicated OpenClaw Agent for ${names}.`,
      );
    }
    for (const { placement, entry } of managed) {
      if (harness.id !== placement.harnessId || harness.mode !== placement.mode) {
        throw new ConfigurationHarnessError(`${entry.name} requires a dedicated OpenClaw Agent.`);
      }
      if (!placement.computeImplementations.includes(computeImplementation)) {
        throw new ConfigurationHarnessError(`${entry.name} requires Kubernetes Compute.`);
      }
    }
    for (const pluginId of imported) {
      const selection = selections[pluginId]!;
      if (
        Object.keys(this.credentials.selectedBindings({ pluginId, selection })).length > 0 &&
        !credentialRuntime?.stagedPluginIds?.has(pluginId)
      ) {
        throw new ConfigurationHarnessError(
          "Bound Plugin credentials require TokenService Sources and staged credential delivery.",
        );
      }
    }
    requireManagedCredentialRuntime(selections, credentialRuntime?.stagedPluginIds);
  }

  validateAgentConfiguration(
    selections: PluginDesiredState,
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): void {
    // The Gateway refuses these settings at every start, before any turn (finding 3091). These
    // plugins run only in an OpenClaw Harness: for another, placement refuses the selection
    // (validatePluginPlacement) and is the refusal to name, since a Codex Configuration's
    // plugins.allow, for example, always leaves them out.
    const conflict = openClawHarnessConfiguration(configuration)
      ? openClawPluginSettingConflict(
          selections,
          configuration,
          openClawManagedPluginIds(),
          `${OCC_DRIVER_ID}:`,
        )
      : undefined;
    if (conflict !== undefined) {
      throw new ConfigurationHarnessError(openClawPluginSettingMessage(conflict));
    }
    const denied = deniedOpenClawSelection(OCC_CATALOG, selections, configuration);
    if (denied !== undefined) {
      throw new ConfigurationHarnessError(openClawToolDenialMessage(denied));
    }
  }
}

export class CodexPluginDriver extends BundledPluginDriverBase implements PluginDriver {
  readonly harnessId = "codex" as const;
  static readonly configurationSchema = CODEX_CONFIGURATION_SCHEMA;
  // TODO: gate all_actions/write_actions on enforceable session constraints before this draft ships.
  // A permissive native session can bypass app-level review despite translation.
  readonly policyCapabilities: PluginPolicyCapabilities = deepFreeze({
    // TODO(policySubject): advertise plugin and tool approvers once upstream Codex plugin approval
    // requests carry policySubject. Until then OpenClaw's Slack resolver returns no approvers for a
    // subject-less request whenever approvals.plugin.slack.plugins is set, so only the Agent-wide
    // list can approve Codex plugin calls.
    approvers: { agent: true, plugin: false, tools: false },
    toolDefaults: {
      enabled: true,
      approval: ["provider_default", "all_actions", "write_actions", "none"],
      reviewer: ["human", "auto"],
    },
    tools: {
      enabled: true,
      approval: ["provider_default", "all_actions", "write_actions", "none"],
      reviewer: [],
    },
    driverPolicySchema: CODEX_POLICY_SCHEMA,
  });

  validatePolicies(selections: PluginDesiredState, defaultApprovers?: PluginApprovers): void {
    this.validate("codex", selections, defaultApprovers);
    // Admission-only check: runtime translation still renders already-admitted revisions unchanged.
    // TODO(policySubject): remove with the capability gate above.
    if (
      Object.values(selections).some(
        (selection) =>
          selection.approvers !== undefined ||
          Object.values(selection.tools ?? {}).some((tool) => tool.approvers !== undefined),
      )
    ) {
      throw new PluginPolicyValidationError("approvers");
    }
  }

  hostedAccountRequests(selections: PluginDesiredState) {
    const entries = Object.entries(selections);
    if (!entries.some(([, selection]) => selection.enabled)) {
      return [];
    }

    const request = (method: "GET" | "POST", path: string) => ({
      method,
      host: CODEX_HOSTED_PLUGIN_API.host,
      port: CODEX_HOSTED_PLUGIN_API.port,
      path: `${CODEX_HOSTED_PLUGIN_API.pathPrefix}${path}`,
    });
    // All selectable entries in the recorded catalog contain a hosted app. Codex checks
    // the app and tool policy before it uses the shared MCP transport for a normal turn.
    const requests = [
      request("GET", "plugins/search"),
      request("GET", "plugins/installed"),
      request("POST", "apps/batch"),
      request("POST", "mcp"),
    ];
    for (const [pluginId, selection] of entries) {
      const id = pluginId.startsWith(`${this.id}:`) ? pluginId : `${this.id}:${pluginId}`;
      const entry = OPENAI_CURATED_CATALOG.find((plugin) => plugin.id === id);
      if (!entry?.remoteId || entry.available === false) {
        throw new ConfigurationHarnessError(
          "The selected Codex plugin has no approved hosted account routes.",
        );
      }
      // Mixed selections need disabled entries' details to detect conflicting shared apps.
      const detail = `plugins/${entry.remoteId}`;
      requests.push(request("GET", detail));
      if (selection.enabled) {
        requests.push(request("POST", `${detail}/install`));
      }
    }
    return requests;
  }

  validateAgentConfiguration(
    selections: PluginDesiredState,
    configuration: Readonly<OpenClawConfigurationDocument>,
  ): void {
    validateCodexAutomaticReviewerPolicy(selections, configuration);
  }
  private readonly catalogReader: CodexPluginCatalogReader | undefined;
  private readonly catalogSource: "hosted" | "openai-curated";
  readonly discoveryCredential: "required" | "none";

  static validateConfiguration(
    configuration: Readonly<Record<string, unknown>>,
  ): readonly ErrorDetail[] {
    try {
      validateCodexConfiguration(configuration);

      return [];
    } catch (error) {
      return error instanceof ConfigurationValidationError
        ? error.error.details
        : [
            {
              path: "",
              code: "INVALID_VALUE",
              message: "Configuration violates the Driver's constraints.",
            },
          ];
    }
  }

  readonly discoveryAccount = codexAccount;

  checkDiscovery(context: DiscoveryContext): PluginDiscoveryDecision | undefined {
    if (context.harnessId !== this.harnessId) {
      return undefined;
    }
    // Curated entries can be read anonymously, but Codex disables them with an API key.
    const hostedCredential = codexLogin(context);
    const decision: PluginDiscoveryDecision = {
      catalog: "default",
      incompatibleLogins: ["api_key"],
      ...(hostedCredential && { hostedCredential }),
    };
    if (hostedCredential && decision.incompatibleLogins?.includes(hostedCredential)) {
      return { ...decision, unavailableReason: "incompatible_login" };
    }
    return this.discoveryCredential === "required" && !hostedCredential
      ? { ...decision, unavailableReason: "credential_required" }
      : decision;
  }

  async discoverCatalog(
    input: PluginDiscoveryAuthentication & { readonly cursor?: string; readonly q?: string },
    signal?: AbortSignal,
  ): Promise<PluginCatalogPage> {
    if (this.catalogSource === "openai-curated") {
      if (input.cursor !== undefined) {
        throw new PluginDiscoveryError("invalid_response");
      }
      const query = input.q?.trim().toLowerCase() ?? "";
      return {
        plugins: this.catalog(OPENAI_CURATED_CATALOG).filter((entry) =>
          [entry.name, entry.id, entry.description ?? ""].some((text) =>
            text.toLowerCase().includes(query),
          ),
        ),
        nextCursor: null,
        setup: CURATED_SETUP,
      };
    }
    return discoverHostedPlugins(input, signal);
  }

  async getCatalogPlugin(
    input: PluginDiscoveryAuthentication & { readonly pluginId: string },
    signal?: AbortSignal,
  ): Promise<PluginCatalogEntry> {
    if (this.catalogSource === "openai-curated") {
      // Details take an entry's remoteId; its listed id names the same entry (finding 3137).
      const entry = OPENAI_CURATED_CATALOG.find(
        (plugin) => plugin.remoteId === input.pluginId || plugin.id === input.pluginId,
      );
      if (!entry) {
        // Name the listed id when the caller left out the marketplace and one entry matches.
        const versioned = OPENAI_CURATED_CATALOG.filter(({ id }) =>
          id.startsWith(`${input.pluginId}@`),
        );
        throw new PluginPolicyValidationError(
          "unknownPlugin",
          this.id,
          input.pluginId,
          versioned.length === 1 ? versioned[0]!.id : undefined,
        );
      }
      return this.catalog([entry])[0]!;
    }
    return getHostedPlugin(input, signal);
  }

  constructor(
    configuration: ConfigurationRecord = {},
    selection: PluginDriverSelection = {},
    catalogReader?: CodexPluginCatalogReader,
  ) {
    const discovery = validateCodexConfiguration(
      requireConfiguration(CodexPluginDriver, configuration),
    );
    super(selection, { id: CODEX_DRIVER_ID, implementation: CODEX_IMPLEMENTATION });
    this.catalogSource = discovery.catalogSource;
    this.discoveryCredential = discovery.catalogSource === "openai-curated" ? "none" : "required";
    this.catalogReader =
      catalogReader ??
      (discovery.reader === undefined
        ? undefined
        : new NativeCodexPluginCatalogReader(discovery.reader));
  }

  async listCatalog(context: PluginDriverContext): Promise<readonly PluginCatalogEntry[]> {
    ensureHarness(context, this.harnessId, "dedicated");
    if (this.catalogSource === "openai-curated") {
      return this.catalog(OPENAI_CURATED_CATALOG);
    }
    if (this.catalogReader === undefined) {
      throw notImplemented(
        "codex-plugin-catalog-discovery",
        "Codex plugin catalog discovery requires configured codexExecutable and codexHome.",
      );
    }
    return this.catalog(await this.catalogReader.listCatalog(context.signal));
  }
}
