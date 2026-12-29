import { Type } from "typebox";
import { repositoryNetworkGrantPattern } from "../repository-network-policy.ts";
import {
  DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH,
  DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN,
} from "../secret-bindings.ts";
import {
  BACKEND_ID_MAX_CHARACTERS,
  BACKEND_ID_PATTERN,
  CREDENTIAL_SOURCE_ID_PATTERN,
  NAME_MAX_CHARACTERS,
  PLAIN_TEXT_PATTERN,
  UUID_V4,
} from "./plain-text.ts";

// The Name and Backend ID text rules live in a module with no dependencies, so the
// installation profile renderer can load them without `pnpm install`.
export {
  BACKEND_ID_MAX_CHARACTERS,
  BACKEND_ID_PATTERN,
  isBackendId,
  isName,
  NAME_MAX_CHARACTERS,
  NAME_RULE,
} from "./plain-text.ts";

export const InstallationId = Type.String({ pattern: `^ins_${UUID_V4}$` });
export const NamespaceId = Type.String({ pattern: `^ns_${UUID_V4}$` });
export const PresetId = Type.String({ pattern: `^pre_${UUID_V4}$` });
export const ConnectionTemplateId = Type.String({
  pattern: `^ctp_${UUID_V4}$`,
});
export const ModelProviderId = Type.String({
  pattern: `^mpr_${UUID_V4}$`,
});
export const ConfigurationId = Type.String({ pattern: `^cfg_${UUID_V4}$` });
export const ServiceAccountId = Type.String({ pattern: `^sa_${UUID_V4}$` });
export const DeviceAuthorizationSessionId = Type.String({ pattern: `^sec_${UUID_V4}$` });
export const CredentialSourceId = Type.String({ pattern: CREDENTIAL_SOURCE_ID_PATTERN });
export const CredentialClientId = Type.String({ pattern: `^ccr_${UUID_V4}$` });
export const CredentialClientDisplayName = Type.String({ minLength: 1, maxLength: 200 });
export const IAMRoleId = Type.String({ minLength: 1, maxLength: 200 });
export const IAMAccessBindingId = Type.String({ minLength: 1, maxLength: 200 });
export const IAMServicePrincipalId = Type.String({ minLength: 1, maxLength: 200 });
export const ConfigurationKindSchema = Type.Literal("agent");
export const HarnessExecutionModeSchema = Type.Union([
  Type.Literal("embedded"),
  Type.Literal("dedicated"),
]);
export const ConfigurationGeneration = Type.Integer({
  minimum: 1,
  maximum: Number.MAX_SAFE_INTEGER,
});
export const AgentId = Type.String({ pattern: `^agt_${UUID_V4}$` });
export const RevisionId = Type.String({ pattern: `^rev_${UUID_V4}$` });
export const AuditId = Type.String({ pattern: `^aud_${UUID_V4}$` });
export const RequestId = Type.String({ pattern: `^req_${UUID_V4}$` });
export const AgentProvisioningWorkId = Type.String({
  minLength: 1,
  maxLength: 200,
  pattern: "^[A-Za-z0-9._~:@/-]{1,200}$",
});
export const HarnessSettings = Type.Record(Type.String(), Type.Unknown(), {
  description: "Nonsecret settings owned and validated by the selected Compute Driver.",
});
export const RevisionHarnessSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    version: Type.String({ minLength: 1 }),
    mode: HarnessExecutionModeSchema,
    modelProviderId: Type.Optional(ModelProviderId),
    overrides: HarnessSettings,
    configuration: HarnessSettings,
  },
  { additionalProperties: false },
);
export const SandboxPolicyVersion = Type.Integer({ minimum: 1, maximum: 2147483647 });
export const AgentDeploymentBody = Type.Object(
  {
    development: Type.Optional(
      Type.Boolean({
        default: false,
        description:
          "Opt in for this deployment only. Required for Embedded execution, execution without a Sandbox, or delivery that lets Agent code read a usable credential. All other access checks still apply.",
      }),
    ),
    harnessOverrides: Type.Optional(HarnessSettings),
  },
  { additionalProperties: false },
);
export const AgentStopQuery = Type.Object(
  { expectedActiveRevisionId: Type.Optional(RevisionId) },
  { additionalProperties: false },
);
export const PlatformId = Type.String({ pattern: "^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$" });
export const PlatformIds = Type.Array(PlatformId, { uniqueItems: true, maxItems: 32 });
export const FirstDeploymentIntent = Type.Object(
  {
    development: AgentDeploymentBody.properties.development,
    key: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._~-]*$" }),
    expectedConfigurationId: ConfigurationId,
    expectedPlatformDrivers: Type.Optional(PlatformIds),
    expectedGeneration: ConfigurationGeneration,
    harnessOverrides: AgentDeploymentBody.properties.harnessOverrides,
  },
  { additionalProperties: false },
);

// Decimal strings below the maximum either have fewer digits or first differ at
// one position with a smaller digit. Keep the wire bound tied to the numeric bound.
const maximumGeneration = String(Number.MAX_SAFE_INTEGER);
const generationPrefixes = [...maximumGeneration].flatMap((digit, index) => {
  const minimum = index === 0 ? 1 : 0;
  const maximum = Number(digit) - 1;
  return maximum < minimum
    ? []
    : [
        `${maximumGeneration.slice(0, index)}[${minimum}-${maximum}][0-9]{${maximumGeneration.length - index - 1}}`,
      ];
});
// Unlike $, the final assertion also rejects a trailing newline.
const generationPattern = `^(?:[1-9][0-9]{0,${maximumGeneration.length - 2}}|${generationPrefixes.join("|")}|${maximumGeneration})(?![\\s\\S])`;

/** Path values stay text until the handler converts the validated decimal generation. */
export const FirstDeploymentRecoveryTuple = Type.Object(
  {
    key: FirstDeploymentIntent.properties.key,
    expectedConfigurationId: ConfigurationId,
    expectedGeneration: Type.String({
      pattern: generationPattern,
      maxLength: maximumGeneration.length,
    }),
  },
  { additionalProperties: false },
);

export const BackendId = Type.String({
  minLength: 1,
  maxLength: BACKEND_ID_MAX_CHARACTERS,
  pattern: BACKEND_ID_PATTERN,
});

export const Timestamp = Type.String({
  format: "date-time",
  pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}[.][0-9]{3}Z$",
});

/** A resource Name: 1 to 200 code points that follow the plain text rule. */
export const Name = Type.String({
  minLength: 1,
  maxLength: NAME_MAX_CHARACTERS,
  pattern: PLAIN_TEXT_PATTERN,
});

export const PluginApproversSchema = Type.Array(
  Type.Object(
    {
      channel: Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z][a-z0-9_-]*$" }),
      id: Type.String({ minLength: 1, maxLength: 200, pattern: "^[^\\u0000-\\u0020\\u007f]+$" }),
    },
    { additionalProperties: false },
  ),
  { maxItems: 64, uniqueItems: true, $id: "PluginApprovers" },
);

export const KubernetesNamespaceName = Type.String({
  minLength: 1,
  maxLength: 63,
  pattern: "^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$",
});

export const Meta = Type.Object({ requestId: RequestId }, { additionalProperties: false });

export const NamedResourceBody = Type.Object({ name: Name }, { additionalProperties: false });

export const CreateNamespaceBody = Type.Object(
  { name: Name, existingNamespace: Type.Optional(KubernetesNamespaceName) },
  { additionalProperties: false },
);

export const EmptyQuery = Type.Object({}, { additionalProperties: false });

export const NamespaceParams = Type.Object(
  { namespaceId: NamespaceId },
  { additionalProperties: false },
);

export const AgentParams = Type.Object(
  { namespaceId: NamespaceId, agentId: AgentId },
  { additionalProperties: false },
);

export const AgentProvisioningParams = Type.Object(
  { namespaceId: NamespaceId, workId: AgentProvisioningWorkId },
  { additionalProperties: false },
);

export const ConfigurationParams = Type.Object(
  { namespaceId: NamespaceId, configurationId: ConfigurationId },
  { additionalProperties: false },
);

export const PresetParams = Type.Object(
  { namespaceId: NamespaceId, presetId: PresetId },
  { additionalProperties: false },
);

export const ServiceAccountParams = Type.Object(
  { namespaceId: NamespaceId, serviceAccountId: ServiceAccountId },
  { additionalProperties: false },
);

export const CredentialSourceParams = Type.Object(
  { namespaceId: NamespaceId, credentialSourceId: CredentialSourceId },
  { additionalProperties: false },
);

export const AgentCredentialSourceParams = Type.Object(
  { namespaceId: NamespaceId, agentId: AgentId, credentialSourceId: CredentialSourceId },
  { additionalProperties: false },
);

export const IAMRoleParams = Type.Object(
  { namespaceId: NamespaceId, roleId: IAMRoleId },
  { additionalProperties: false },
);

export const IAMAccessBindingParams = Type.Object(
  { namespaceId: NamespaceId, bindingId: IAMAccessBindingId },
  { additionalProperties: false },
);

export const IAMServicePrincipalParams = Type.Object(
  { namespaceId: NamespaceId, servicePrincipalId: IAMServicePrincipalId },
  { additionalProperties: false },
);

export const RevisionParams = Type.Object(
  { namespaceId: NamespaceId, agentId: AgentId, revisionId: RevisionId },
  { additionalProperties: false },
);

export const DeploymentParams = Type.Object(
  { namespaceId: NamespaceId, agentId: AgentId, deploymentId: RevisionId },
  { additionalProperties: false },
);

/** Query strings are not coerced; boolean values are exact text. */
export const ServiceAccountDeleteQuery = Type.Object(
  {
    force: Type.Optional(
      Type.Union([Type.Literal("true"), Type.Literal("false")], {
        description:
          "`true` deletes an account whose issued access token no ChatGPT Backend can revoke, and leaves the token for a ChatGPT workspace administrator to revoke at the provider. With a ChatGPT Backend configured it is ignored and the token is revoked as usual.",
      }),
    ),
  },
  { additionalProperties: false },
);

/** Query strings are not coerced; numeric and boolean values are exact decimal text. */
export const AgentRuntimeLogsQuery = Type.Object(
  {
    source: Type.Union([Type.Literal("gateway"), Type.Literal("agent"), Type.Literal("sandbox")]),
    pod: Type.Optional(
      Type.String({ minLength: 1, maxLength: 253, pattern: "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$" }),
    ),
    container: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 253,
        pattern: "^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$",
        description:
          "Actual container in an owned Pod, including init containers. Defaults to the first advertised main container.",
      }),
    ),
    previous: Type.Optional(Type.Union([Type.Literal("true"), Type.Literal("false")])),
    tailLines: Type.Optional(
      Type.String({
        pattern: "^(?:[1-9][0-9]{0,2}|1000)$",
        description: "Lines from the end of the stream, 1 to 1000; default 200.",
      }),
    ),
    sinceSeconds: Type.Optional(
      Type.String({
        pattern: "^(?:[1-9][0-9]{0,3}|[1-7][0-9]{4}|8[0-5][0-9]{3}|86[0-3][0-9]{2}|86400)$",
        description: "Only lines newer than this many seconds, 1 to 86400.",
      }),
    ),
    minLevel: Type.Optional(
      Type.Union(
        [Type.Literal("error"), Type.Literal("warn"), Type.Literal("info"), Type.Literal("debug")],
        {
          description:
            "Return only lines at this level or above; lines of unknown level, gaps and withheld counts are always returned. Default: every level.",
        },
      ),
    ),
    cursor: Type.Optional(
      Type.String({
        maxLength: 2048,
        pattern: "^v[12]\\.[A-Za-z0-9_-]{1,1900}\\.[A-Za-z0-9_-]{43}$",
        description: "Opaque cursor returned by the previous page of the same view.",
      }),
    ),
    download: Type.Optional(
      Type.Union([Type.Literal("true"), Type.Literal("false")], {
        description:
          "`true` returns the last 1000 lines as a text/plain attachment and is audited per download; it cannot be combined with `cursor`.",
      }),
    ),
  },
  { additionalProperties: false },
);

/**
 * Query strings are not coerced; `limit` is exact decimal text. The cursor holds only the
 * revision number the next page starts below (at most 15 digits, so always a safe integer). It
 * needs no signature: every listed revision is still authorized one by one, and the server only
 * issues a cursor naming a revision the caller can read.
 */
export const AgentRevisionListQuery = Type.Object(
  {
    limit: Type.Optional(
      Type.String({
        pattern: "^(?:[1-9][0-9]?|100)$",
        description: "Agent revisions per page, 1 to 100; default 50.",
      }),
    ),
    cursor: Type.Optional(
      Type.String({
        maxLength: 32,
        pattern: "^v1\\.[1-9][0-9]{0,14}$",
        description: "Opaque cursor from `meta.nextCursor` of the previous page.",
      }),
    ),
  },
  { additionalProperties: false },
);

export const WORKSPACE_FILE_NAMES = Object.freeze([
  "AGENTS.md",
  "SOUL.md",
  "IDENTITY.md",
  "USER.md",
] as const);

export const WorkspaceFileName = Type.Enum([...WORKSPACE_FILE_NAMES]);

export const WorkspaceFileParams = Type.Object(
  { namespaceId: NamespaceId, agentId: AgentId, name: WorkspaceFileName },
  { additionalProperties: false },
);

export const JsonValue = Type.Union(
  [
    Type.String(),
    Type.Boolean(),
    Type.Number(),
    Type.Null(),
    Type.Array(Type.Ref("SafeJsonValue")),
    Type.Object({}, { additionalProperties: Type.Ref("SafeJsonValue") }),
  ],
  { $id: "SafeJsonValue" },
);

export const ConfigurationValues = Type.Object(
  {},
  {
    additionalProperties: Type.Ref("SafeJsonValue"),
    description: "A native OpenClaw configuration document.",
  },
);

export const HarnessAuthBindingSchema = Type.Union([
  Type.Object({ method: Type.Literal("runtime") }, { additionalProperties: false }),
  Type.Object(
    {
      method: Type.Literal("codex_pat"),
      source: Type.Object(
        { kind: Type.Literal("service_account"), namespaceId: NamespaceId, id: ServiceAccountId },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { method: Type.Literal("credential_source"), sourceId: CredentialSourceId },
    { additionalProperties: false },
  ),
]);

export const MAX_AGENT_CREDENTIAL_SOURCES = 64;

export const DirectCredentialEnvironment = Type.String({
  minLength: 1,
  maxLength: DIRECT_CREDENTIAL_ENVIRONMENT_MAX_LENGTH,
  pattern: DIRECT_CREDENTIAL_ENVIRONMENT_PATTERN.source,
  description:
    "Caller-chosen placeholder environment variable name for a direct template-associated Credential Source. Must match ^[A-Z][A-Z0-9_]*$, be at most 128 characters, and avoid reserved runtime, OS, and driver variable names.",
});

export const AgentCredentialSourcesSchema = Type.Array(
  Type.Object(
    {
      sourceId: CredentialSourceId,
      environment: Type.Optional(DirectCredentialEnvironment),
    },
    { additionalProperties: false },
  ),
  {
    maxItems: MAX_AGENT_CREDENTIAL_SOURCES,
    uniqueItems: true,
    description:
      "Credential Source bindings selected for the Agent. A credential_source harnessAuth binding selects one listed sourceId. Direct template-associated Sources include a placeholder environment variable name. OCC authorizes each Source and requires a supported delivery path at deployment. This field contains no credential values.",
  },
);

export const CredentialSourceReference = Type.Object(
  { kind: Type.Literal("credential_source"), namespaceId: NamespaceId, id: CredentialSourceId },
  {
    additionalProperties: false,
    description:
      'Exact OCC credential source reference. Shape: `{ "kind": "credential_source", "namespaceId": "ns_...", "id": "cs_..." }`.',
  },
);

export const CredentialSourceType = Type.String({
  minLength: 1,
  maxLength: 64,
  pattern: "^[a-z][a-z0-9-]{0,63}$",
  description:
    "Source type accepted by the Driver registering the credential, for example `openai`.",
});

export const CredentialSourceConfig = Type.Record(
  Type.String(),
  Type.String({ minLength: 1, maxLength: 2048 }),
  {
    maxProperties: 32,
    description: "Non-secret source configuration keyed by catalog field name.",
  },
);

export const SecretDelivery = Type.Object(
  { type: Type.Literal("env") },
  {
    additionalProperties: false,
    description: 'Gateway delivery mode. Only `{ "type": "env" }` is supported.',
  },
);

export const SecretBinding = Type.Object(
  {
    source: CredentialSourceReference,
    delivery: Type.Optional(SecretDelivery),
  },
  {
    additionalProperties: false,
    description:
      'Maps one Gateway environment variable to a ready static Credential Source in this Namespace. Set `source.kind` to `"credential_source"`. Delivery defaults to `"env"`.',
  },
);

export const SecretBindings = Type.Record(
  Type.String({
    minLength: 1,
    maxLength: 253,
    pattern: "^[A-Za-z_][A-Za-z0-9_]*$",
  }),
  SecretBinding,
  {
    maxProperties: 64,
    description:
      "Bind up to 64 Gateway environment variables. Admission rejects reserved names, including platform, model authentication and proxy settings. Use Agent.harnessAuth for model credentials.",
  },
);

export const SecretValue = Type.String({
  minLength: 1,
  maxLength: 65536,
  pattern: "^[^\\u0000]*$",
  description:
    "Protected Secret value. It must be nonempty UTF-8 without NUL; OCC accepts at most 65,536 UTF-8 bytes and still enforces the route request body limit.",
});

export const AgentRuntimeCredentialsBody = Type.Object({}, { additionalProperties: false });

export const DiscoverAgentModelsBody = Type.Union([
  Type.Object(
    { modelProviderId: ModelProviderId, sourceId: CredentialSourceId },
    { additionalProperties: false, title: "Saved Model Provider and Namespace Credential Source" },
  ),
  Type.Object(
    {
      provider: Type.Union([Type.Literal("openai"), Type.Literal("anthropic")]),
      authMethod: Type.Union([Type.Literal("api_key"), Type.Literal("codex_pat")]),
      apiKey: Type.String({ minLength: 1, maxLength: 8192, pattern: "\\S", writeOnly: true }),
    },
    { additionalProperties: false, title: "Built-in provider and supplied credential" },
  ),
]);
export type DiscoverAgentModelsBody = Type.Static<typeof DiscoverAgentModelsBody>;

export const PLUGIN_CATALOG_HARNESSES = ["openclaw", "codex"] as const;
export const PluginCatalogHarnessId = Type.Union(
  PLUGIN_CATALOG_HARNESSES.map((id) => Type.Literal(id)),
);

const PluginCatalogPageFields = {
  harnessId: PluginCatalogHarnessId,
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 8192 })),
  q: Type.Optional(Type.String({ maxLength: 1024 })),
};
const NamespacePluginCatalogFields = {
  catalog: Type.Literal("namespace", {
    description:
      "List imported plugins available in this Namespace without using a hosted account.",
  }),
  q: PluginCatalogPageFields.q,
};
const CombinedPluginCatalogFields = {
  catalog: Type.Literal("combined", {
    description:
      "List compatible bundled plugins and readable Namespace imports without a hosted account.",
  }),
  q: PluginCatalogPageFields.q,
};
const PluginCatalogDetailsFields = {
  harnessId: PluginCatalogHarnessId,
  pluginId: Type.String({ minLength: 1, maxLength: 256 }),
};

// At most one credential source is accepted; the selected Driver determines whether it is required.
export const DiscoverAgentPluginsBody = Type.Union([
  Type.Object(
    { ...PluginCatalogPageFields, credentialSource: CredentialSourceReference },
    { additionalProperties: false },
  ),
  Type.Object(PluginCatalogPageFields, { additionalProperties: false }),
  Type.Object(
    { harnessId: PluginCatalogHarnessId, ...CombinedPluginCatalogFields },
    { additionalProperties: false },
  ),
  Type.Object(
    { harnessId: PluginCatalogHarnessId, ...NamespacePluginCatalogFields },
    { additionalProperties: false },
  ),
]);

const mcpDiscoveryConnection = Type.Object(
  {
    slot: Type.String({ minLength: 1, maxLength: 128 }),
    sourceId: Type.Union([CredentialSourceId, Type.Null()], {
      description: "Use null to list tools without credentials for a public MCP slot.",
    }),
  },
  { additionalProperties: false },
);

export const DiscoverAgentPluginDetailsBody = Type.Union([
  Type.Object(
    {
      ...PluginCatalogDetailsFields,
      managedConnection: mcpDiscoveryConnection,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { ...PluginCatalogDetailsFields, credentialSource: CredentialSourceReference },
    { additionalProperties: false },
  ),
  Type.Object(PluginCatalogDetailsFields, { additionalProperties: false }),
]);

export const DiscoverSavedAgentPluginsBody = Type.Union([
  Type.Object(
    {
      credentialSource: Type.Optional(CredentialSourceReference),
      cursor: PluginCatalogPageFields.cursor,
      q: PluginCatalogPageFields.q,
    },
    { additionalProperties: false },
  ),
  Type.Object(CombinedPluginCatalogFields, { additionalProperties: false }),
  Type.Object(NamespacePluginCatalogFields, { additionalProperties: false }),
]);

export const DiscoverSavedAgentPluginDetailsBody = Type.Union([
  Type.Object(
    {
      pluginId: Type.String({ minLength: 1, maxLength: 256 }),
      credentialSource: Type.Optional(CredentialSourceReference),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      pluginId: Type.String({ minLength: 1, maxLength: 256 }),
      managedConnection: mcpDiscoveryConnection,
    },
    { additionalProperties: false },
  ),
]);

export const PermissionActionSchema = Type.Union([
  Type.Literal("create"),
  Type.Literal("read"),
  Type.Literal("update"),
  Type.Literal("delete"),
  Type.Literal("deploy"),
  Type.Literal("operate"),
  Type.Literal("interact"),
  Type.Literal("administer"),
  Type.Literal("read_logs"),
  Type.Literal("manage_policy"),
  Type.Literal("read_audit"),
  Type.Literal("publish_plugins"),
  Type.Literal("read_audit_content"),
  Type.Literal("delete_audit"),
]);

export const ResourceKindSchema = Type.Union([
  Type.Literal("installation"),
  Type.Literal("namespace"),
  Type.Literal("configuration"),
  Type.Literal("preset"),
  Type.Literal("service_account"),
  Type.Literal("agent"),
  Type.Literal("agent_revision"),
  Type.Literal("credential_source"),
  Type.Literal("sandbox_policy"),
]);

export const NamespacePolicyResourceKindSchema = Type.Union([
  Type.Literal("namespace"),
  Type.Literal("agent"),
  Type.Literal("agent_revision"),
  Type.Literal("configuration"),
  Type.Literal("credential_source"),
  Type.Literal("sandbox_policy"),
  Type.Literal("preset"),
  Type.Literal("service_account"),
]);

export const IAMPermissionBody = Type.Object(
  { action: PermissionActionSchema, resourceKind: NamespacePolicyResourceKindSchema },
  { additionalProperties: false },
);

export const CreateIAMRoleBody = Type.Object(
  {
    name: Type.Optional(Name),
    permissions: Type.Array(IAMPermissionBody, { minItems: 1, maxItems: 64 }),
  },
  { additionalProperties: false },
);

export const CreateIAMServicePrincipalBody = Type.Object({}, { additionalProperties: false });

export const CreateIAMAccessBindingBody = Type.Object(
  {
    subjectKind: Type.Literal("identity"),
    subjectId: Type.String({ minLength: 1, maxLength: 200 }),
    roleId: IAMRoleId,
    resourceKind: NamespacePolicyResourceKindSchema,
    resourceId: Type.String({ minLength: 1, maxLength: 200 }),
  },
  { additionalProperties: false },
);

export const CreateConfigurationBody = Type.Object(
  {
    kind: ConfigurationKindSchema,
    values: ConfigurationValues,
    secretBindings: Type.Optional(SecretBindings),
  },
  { additionalProperties: false },
);

export const UpdateConfigurationBody = Type.Object(
  {
    values: ConfigurationValues,
    secretBindings: Type.Optional(SecretBindings),
    expectedGeneration: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: Number.MAX_SAFE_INTEGER,
        description:
          "The generation this update replaces, from the caller's last read. A Configuration at another generation refuses the update with 409 and an `/expectedGeneration` detail, and keeps its content. Omitted, the update replaces whatever generation is current.",
      }),
    ),
  },
  { additionalProperties: false },
);

export const CreateServiceAccountBody = Type.Object(
  { name: Name },
  { additionalProperties: false },
);

export const CreateServiceAccountCredentialBody = Type.Object({}, { additionalProperties: false });

const RepositoryBindingSelector = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
});

export const RepositoryBindingRequestSchema = Type.Object(
  {
    repositoryRef: RepositoryBindingSelector,
    profile: Type.Optional(RepositoryBindingSelector),
  },
  { additionalProperties: false },
);

export const RepositoryBindingSelectionSchema = Type.Object(
  { repositoryRef: RepositoryBindingSelector, profile: RepositoryBindingSelector },
  { additionalProperties: false },
);

export const RepositoryNetworkGrantSchema = Type.Object(
  {
    repository: Type.String({
      pattern: repositoryNetworkGrantPattern.source,
      description: "Canonical lowercase GitHub owner/name without a .git suffix.",
      not: { type: "string", pattern: "\\.git$|\\s" },
    }),
    access: Type.Union([Type.Literal("read"), Type.Literal("write")]),
  },
  { additionalProperties: false },
);

export const GitHubNumericId = Type.String({ pattern: "^[1-9][0-9]{0,15}$" });
export const GitHubApiLimits = Type.Object(
  { pull_requests: Type.Literal("write") },
  { additionalProperties: false },
);
export const RepositoryReview = Type.String({
  pattern: "^[a-f0-9]{64}$",
  description:
    "Return this opaque value unchanged for the selected repository. OCC rejects stale choices when the account, path or effective permissions change.",
});

export const RepositoryAssignmentVersion = Type.String({
  pattern: "^[a-f0-9]{32}$",
  description: "Opaque version of the GitHub account and repository choices saved on this Agent.",
});

export const RepositoryOptionsQuery = Type.Object(
  {
    githubAppClientId: Type.Optional(CredentialClientId),
    githubInstallationId: Type.Optional(GitHubNumericId),
  },
  { additionalProperties: false },
);

export const RepositoryAccessSchema = Type.Object(
  {
    defaultProfile: RepositoryBindingSelector,
    githubAppClientId: Type.Optional(CredentialClientId),
    githubInstallationId: Type.Optional(GitHubNumericId),
    repositories: Type.Array(
      Type.Object(
        {
          ...RepositoryBindingRequestSchema.properties,
          access: Type.Optional(RepositoryNetworkGrantSchema.properties.access),
          repository: Type.Optional(RepositoryNetworkGrantSchema.properties.repository),
          review: Type.Optional(RepositoryReview),
        },
        { additionalProperties: false },
      ),
      { maxItems: 16 },
    ),
  },
  {
    additionalProperties: false,
    description:
      "An omitted profile inherits defaultProfile. For a GitHub App Client use github-repository and specify read or write per repository. For Console-managed Git, select one installation. Keep repositoryRef and copy repository and review from githubSelection. Stay within each grant and use the same permissions, including pull request creation, for every selected repository.",
  },
);

export const RepositoryBindingSelectionsSchema = Type.Array(RepositoryBindingSelectionSchema, {
  minItems: 1,
  maxItems: 16,
});

export const GatewayManagedModeSchema = Type.Boolean({
  description:
    "Whether OCE restricts Gateway-local administration. Defaults on when the selected Compute Driver supports it, otherwise off. Changing the setting requires Installation administer permission and takes effect on deployment.",
});

export const AgentNetworkProxySchema = Type.Object(
  {
    url: Type.String({
      minLength: 1,
      maxLength: 2048,
      description:
        "HTTP or HTTPS upstream endpoint for Gateway channel traffic only. Do not include credentials.",
    }),
    credentialSourceId: Type.Optional(CredentialSourceId),
  },
  { additionalProperties: false },
);

export const CreateAgentBody = Type.Object(
  {
    initialWorkspaceFiles: Type.Optional(
      Type.Object(
        Object.fromEntries(
          WORKSPACE_FILE_NAMES.map((name) => [
            name,
            Type.Optional(Type.String({ maxLength: 16 * 1024, pattern: "^[^\\u0000]*$" })),
          ]),
        ),
        { additionalProperties: false },
      ),
    ),
    workspaceDefaultsId: Type.Optional(Type.String({ pattern: "^[a-f0-9]{64}$" })),
    name: Name,
    modelProviderId: Type.Optional(ModelProviderId),
    configurationId: ConfigurationId,
    nativeAdmin: Type.Optional(
      Type.Boolean({
        description:
          "Enable Agent browser access with server-derived settings. Requires Configuration update permission, expectedConfigurationGeneration, and an unreferenced Configuration. Chat requires Agent interact; full administration requires Agent administer.",
      }),
    ),
    expectedConfigurationGeneration: Type.Optional(ConfigurationGeneration),
    backendId: Type.Optional(Type.Union([BackendId, Type.Null()])),
    harnessAuth: Type.Optional(Type.Union([HarnessAuthBindingSchema, Type.Null()])),
    credentialSources: Type.Optional(AgentCredentialSourcesSchema),
    executionMode: Type.Optional(HarnessExecutionModeSchema),
    gatewayManagedMode: Type.Optional(GatewayManagedModeSchema),
    platformDrivers: Type.Optional(PlatformIds),
    networkProxy: Type.Optional(AgentNetworkProxySchema),
    plugins: Type.Optional(Type.Ref("PluginDesiredState")),
    pluginApprovers: Type.Optional(Type.Ref("PluginApprovers")),
    repositoryAccess: Type.Optional(RepositoryAccessSchema),
  },
  { additionalProperties: false },
);

export const ProvisionAgentConfigurationBody = Type.Object(
  {
    kind: ConfigurationKindSchema,
    values: ConfigurationValues,
    secretBindings: Type.Optional(SecretBindings),
  },
  { additionalProperties: false },
);

export const ProvisionAgentBody = Type.Object(
  {
    development: AgentDeploymentBody.properties.development,
    requestId: RequestId,
    nativeAdmin: Type.Optional(
      Type.Boolean({
        description:
          "Opt in to native admin UI access on this Agent's exact OCE HTTPS origin before its first deployment. Requires native admin access enabled on the Installation. Defaults to false.",
      }),
    ),
    initialWorkspaceFiles: Type.Optional(CreateAgentBody.properties.initialWorkspaceFiles),
    workspaceDefaultsId: Type.Optional(CreateAgentBody.properties.workspaceDefaultsId),
    name: Name,
    configuration: ProvisionAgentConfigurationBody,
    modelProviderId: Type.Optional(ModelProviderId),
    backendId: Type.Optional(Type.Union([BackendId, Type.Null()])),
    harnessAuth: Type.Optional(
      Type.Union([HarnessAuthBindingSchema, Type.Null()], {
        description:
          "Use `credential_source` with the ID of a ready Source that the caller can operate and the deployment supports. For an issued ServiceAccount, select its Source. Passing the same-Namespace ServiceAccount directly as `codex_pat` returns 409. A missing value, null, `runtime` or a cross-Namespace account returns 400.",
      }),
    ),
    executionMode: Type.Optional(HarnessExecutionModeSchema),
    gatewayManagedMode: Type.Optional(GatewayManagedModeSchema),
    networkProxy: Type.Optional(AgentNetworkProxySchema),
    plugins: Type.Optional(Type.Ref("PluginDesiredState")),
    pluginApprovers: Type.Optional(Type.Ref("PluginApprovers")),
    repositoryAccess: Type.Optional(RepositoryAccessSchema),
  },
  { additionalProperties: false },
);

// Preview and option IDs are opaque references, not paths or URLs.
const gatewayImportId = Type.String({
  minLength: 1,
  maxLength: 128,
  pattern: "^[A-Za-z0-9._:-]+$",
});
// The POST body is the gzip archive itself, never a JSON string or multipart upload.
export const GATEWAY_IMPORT_METADATA_HEADER = "x-occ-import-metadata";
export const GatewayImportMetadataHeader = Type.Object({
  [GATEWAY_IMPORT_METADATA_HEADER]: Type.String({
    minLength: 1,
    maxLength: 4096,
    pattern: "^[A-Za-z0-9_-]+$",
    description: "Unpadded base64url UTF-8 JSON: {name,model,sourceId}.",
  }),
});
export const GatewayImportTarget = Type.Object(
  {
    name: CreateAgentBody.properties.name,
    model: Type.String({ maxLength: 200, pattern: "^openai/[A-Za-z0-9][A-Za-z0-9._-]*$" }),
    sourceId: CredentialSourceId,
  },
  { additionalProperties: false },
);
export type GatewayImportTarget = Type.Static<typeof GatewayImportTarget>;

const digest = Type.String({ pattern: "^[a-f0-9]{64}$" });
const workspacePath = Type.String({ minLength: 1, maxLength: 1024 });
export const GatewayImportInventory = Type.Array(
  Type.Object(
    {
      path: workspacePath,
      size: Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
      sha256: digest,
      options: Type.Array(
        Type.Object(
          {
            optionId: gatewayImportId,
            action: Type.Union([
              Type.Literal("omit"),
              Type.Literal("copy"),
              Type.Literal("activate"),
            ]),
            destination: Type.Optional(workspacePath),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: 8 },
      ),
    },
    { additionalProperties: false },
  ),
  { maxItems: 1024 },
);
export type GatewayImportInventory = Type.Static<typeof GatewayImportInventory>;

// Fixed field names and dispositions only. Never echo strings or arbitrary keys from a backup.
export const GatewayImportReport = Type.Array(
  Type.Object(
    {
      field: Type.Union([
        Type.Literal("model"),
        Type.Literal("thinkingDefault"),
        Type.Literal("verboseDefault"),
        Type.Literal("gateway.bind"),
        Type.Literal("gateway.auth"),
        Type.Literal("channels"),
        Type.Literal("credentials"),
        Type.Literal("plugins"),
        Type.Literal("workspace"),
        Type.Literal("other"),
      ]),
      decision: Type.Union([
        Type.Literal("kept"),
        Type.Literal("replaced"),
        Type.Literal("omitted"),
      ]),
    },
    { additionalProperties: false },
  ),
  { maxItems: 32 },
);
export type GatewayImportReport = Type.Static<typeof GatewayImportReport>;

// Only counts and a commitment leave protected history conversion. No source
// keys, table names, cell values or private paths belong in a preview.
const excludedCount = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
export const GatewayImportSourceReview = Type.Object(
  {
    version: Type.Literal(1),
    sha256: digest,
    excludedMetadata: excludedCount,
    excludedRows: Type.Object(
      {
        agent: excludedCount,
        shared: excludedCount,
        client: Type.Optional(excludedCount),
        daemon: Type.Optional(excludedCount),
        quarantine: Type.Optional(excludedCount),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);
export type GatewayImportSourceReview = Type.Static<typeof GatewayImportSourceReview>;

export const GatewayImportPreviewResponse = Type.Object(
  {
    previewId: gatewayImportId,
    installationId: InstallationId,
    namespaceId: NamespaceId,
    actorId: Type.String(),
    expiresAt: Type.String({ format: "date-time" }),
    ...GatewayImportTarget.properties,
    imageDigest: Type.String({ pattern: "^sha256:[a-f0-9]{64}$" }),
    archiveDigest: digest,
    inventoryDigest: digest,
    sourceReview: GatewayImportSourceReview,
    report: Type.Array(
      Type.Object(
        {
          ...GatewayImportReport.items.properties,
          reason: Type.Union([
            Type.Literal("Supported destination setting."),
            Type.Literal("Controlled by the destination."),
            Type.Literal("Not transferred by Gateway import."),
          ]),
          remedy: Type.Union([
            Type.Literal("Review before Apply."),
            Type.Literal("Confirm destination settings before Apply."),
            Type.Literal("Configure separately if needed."),
          ]),
        },
        { additionalProperties: false },
      ),
      { maxItems: 32 },
    ),
    inventory: GatewayImportInventory,
  },
  { additionalProperties: false },
);
export type GatewayImportPreviewResponse = Type.Static<typeof GatewayImportPreviewResponse>;
export const GatewayImportPreviewParams = Type.Object({
  namespaceId: NamespaceId,
  previewId: gatewayImportId,
});

export const GatewayImportProvisionBody = Type.Object(
  {
    kind: Type.Literal("gatewayImport"),
    requestId: RequestId,
    previewId: gatewayImportId,
    inventoryDigest: Type.String({ pattern: "^[a-f0-9]{64}$" }),
    optionIds: Type.Array(gatewayImportId, { uniqueItems: true }),
    development: Type.Boolean(),
  },
  {
    additionalProperties: false,
    description:
      "Apply a reviewed Gateway import. Submit the preview's inventory digest and selected option IDs. OCC resolves the Agent name, Configuration and credential bindings.",
  },
);

// Ordinary provisioning has no kind. Validate only the selected shape so an
// invalid ordinary request does not report missing import fields (and vice versa).
export const ProvisionAgentRequestBody = Type.Dependent(
  Type.Object({ kind: Type.Unknown() }),
  GatewayImportProvisionBody,
  ProvisionAgentBody,
  { type: "object" },
);

export const ValidateAgentCreateBody = Type.Object(
  {
    development: Type.Optional(
      Type.Boolean({
        description:
          "Omit to validate a stopped draft. Send true or false to check the proposed deployment choice as well. Validation does not save the choice.",
      }),
    ),
    modelProviderId: Type.Optional(ModelProviderId),
    name: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: NAME_MAX_CHARACTERS,
        pattern: PLAIN_TEXT_PATTERN,
        description:
          "The Agent name create will use. A name that another Agent in the Namespace has is refused with create's `409`.",
      }),
    ),
    initialWorkspaceFiles: Type.Optional(CreateAgentBody.properties.initialWorkspaceFiles),
    configuration: Type.Object(
      {
        kind: ConfigurationKindSchema,
        values: ConfigurationValues,
        secretBindings: Type.Optional(SecretBindings),
      },
      {
        additionalProperties: false,
        description:
          "The Agent Configuration the caller will save, not yet saved. With `secretBindings`, a channel credential reference without a binding is refused where Configuration create refuses it (the bundled Kubernetes Compute); OCC does not read the bound Sources. Without them, that check is skipped.",
      },
    ),
    executionMode: Type.Optional(HarnessExecutionModeSchema),
    gatewayManagedMode: Type.Optional(GatewayManagedModeSchema),
    networkProxy: Type.Optional(AgentNetworkProxySchema),
    plugins: Type.Optional(Type.Ref("PluginDesiredState")),
    pluginApprovers: Type.Optional(Type.Ref("PluginApprovers")),
    harnessAuth: Type.Optional(
      Type.Union(
        [
          HarnessAuthBindingSchema,
          Type.Object(
            { method: Type.Union([Type.Literal("api_key"), Type.Literal("codex_pat")]) },
            { additionalProperties: false },
          ),
          Type.Null(),
        ],
        {
          description:
            "Send the selected binding or just its planned login method before creating a Credential Source. Omit it or send null to skip the authentication check.",
        },
      ),
    ),
  },
  { additionalProperties: false },
);

export const UpdateAgentBody = Type.Object(
  {
    expectedRepositoryAssignmentVersion: Type.Optional({
      ...RepositoryAssignmentVersion,
      description:
        "Required when clearing a saved GitHub account. Copy `data.repositoryAssignmentVersion` from the Agent read. If it is missing or stale, the clear returns HTTP 409. Reread the Agent and review its current assignment before trying again.",
    }),
    repositoryStandingApproval: Type.Optional(
      Type.Union([
        Type.Object(
          {
            repositoryRef: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" }),
            approvalId: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" }),
            approved: Type.Literal(true),
            duration: Type.Literal("until-removed"),
            expectedScopeFingerprint: Type.String({ pattern: "^[a-f0-9]{64}$" }),
          },
          { additionalProperties: false },
        ),
        Type.Object(
          {
            repositoryRef: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" }),
            approvalId: Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" }),
            approved: Type.Literal(false),
            expectedGeneration: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
          },
          { additionalProperties: false },
        ),
      ]),
    ),
    modelProviderId: Type.Optional(Type.Union([ModelProviderId, Type.Null()])),
    configurationId: Type.Optional(ConfigurationId),
    backendId: Type.Optional(Type.Union([BackendId, Type.Null()])),
    harnessAuth: Type.Optional(Type.Union([HarnessAuthBindingSchema, Type.Null()])),
    credentialSources: Type.Optional(AgentCredentialSourcesSchema),
    executionMode: Type.Optional(HarnessExecutionModeSchema),
    gatewayManagedMode: Type.Optional(GatewayManagedModeSchema),
    platformDrivers: Type.Optional(PlatformIds),
    networkProxy: Type.Optional(Type.Union([AgentNetworkProxySchema, Type.Null()])),
    plugins: Type.Optional(Type.Ref("PluginDesiredState")),
    pluginApprovers: Type.Optional(Type.Union([Type.Ref("PluginApprovers"), Type.Null()])),
    repositoryAccess: Type.Optional(RepositoryAccessSchema),
  },
  {
    additionalProperties: false,
    anyOf: [
      { required: ["configurationId"] },
      { required: ["gatewayManagedMode"] },
      { required: ["platformDrivers"] },
      { required: ["networkProxy"] },
      { required: ["modelProviderId"] },
    ],
  },
);

const ChannelDirectoryContextKeyPattern = "^[a-zA-Z][a-zA-Z0-9_]{0,63}$";
// Type.Record with a key pattern does not refuse other keys; name both rules explicitly.
const ChannelDirectoryContext = Type.Unsafe<Record<string, string>>({
  type: "object",
  description: "Nonsecret lookup fields that the provider's Channel Driver declares.",
  maxProperties: 8,
  propertyNames: { pattern: ChannelDirectoryContextKeyPattern },
  additionalProperties: false,
  patternProperties: {
    [ChannelDirectoryContextKeyPattern]: Type.String({
      minLength: 1,
      maxLength: 200,
      pattern: "^[^\\u0000-\\u001f\\u007f]+$",
    }),
  },
});

const ChannelDirectoryLookupFields = {
  sourceId: CredentialSourceId,
  provider: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 64,
      pattern: "^[a-z][a-z0-9_-]*$",
      description:
        "Channel provider whose installed Channel Driver serves the lookup. Omitted means `slack`.",
    }),
  ),
  context: Type.Optional(ChannelDirectoryContext),
  kind: Type.Union([Type.Literal("users"), Type.Literal("channels")]),
  query: Type.Optional(Type.String({ maxLength: 200, pattern: "^[^\\u0000]*$" })),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 2048, pattern: "^[^\\u0000]*$" })),
};

const ChannelDirectoryHydrationFields = {
  sourceId: CredentialSourceId,
  provider: ChannelDirectoryLookupFields.provider,
  context: ChannelDirectoryLookupFields.context,
  kind: Type.Union([Type.Literal("users"), Type.Literal("channels")]),
  ids: Type.Array(
    Type.String({ minLength: 1, maxLength: 200, pattern: "^[^\\u0000-\\u001f\\u007f]+$" }),
    { minItems: 1, maxItems: 20, uniqueItems: true },
  ),
};

export const ChannelDirectoryLookupBody = Type.Union([
  Type.Object(ChannelDirectoryLookupFields, { additionalProperties: false }),
  Type.Object(
    { ...ChannelDirectoryLookupFields, agentId: AgentId },
    { additionalProperties: false },
  ),
  Type.Object(
    { ...ChannelDirectoryLookupFields, configurationId: ConfigurationId },
    { additionalProperties: false },
  ),
  Type.Object(ChannelDirectoryHydrationFields, { additionalProperties: false }),
  Type.Object(
    { ...ChannelDirectoryHydrationFields, agentId: AgentId },
    { additionalProperties: false },
  ),
  Type.Object(
    { ...ChannelDirectoryHydrationFields, configurationId: ConfigurationId },
    { additionalProperties: false },
  ),
]);

export const UpdateWorkspaceFileBody = Type.Object(
  {
    content: Type.String({
      maxLength: 16 * 1024,
      pattern: "^[^\\u0000]*$",
      description:
        "Workspace file content. The controller also enforces a 16 KiB UTF-8 byte limit and rejects unpaired UTF-16 surrogates.",
    }),
  },
  { additionalProperties: false },
);

export const PluginReviewerSchema = Type.Union([Type.Literal("human"), Type.Literal("auto")]);

export const PluginApprovalModeSchema = Type.Union([
  Type.Literal("provider_default"),
  Type.Literal("all_actions"),
  Type.Literal("write_actions"),
  Type.Literal("none"),
]);

export const ERROR_DETAIL_CODES = Object.freeze([
  "REQUIRED",
  "UNKNOWN_FIELD",
  "INVALID_TYPE",
  "INVALID_FORMAT",
  "INVALID_VALUE",
  "TOO_LONG",
  "TOO_DEEP",
  "INVALID_RANGE",
  "OUTSIDE_CEILING",
] as const);

export const ERROR_CODES = Object.freeze([
  "INVALID_REQUEST",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "NOT_FOUND",
  "METHOD_NOT_ALLOWED",
  "INSTALLATION_EXISTS",
  "RESOURCE_CONFLICT",
  "AGENT_DELETING",
  "NAMESPACE_NOT_READY",
  "NAMESPACE_NOT_EMPTY",
  "PAYLOAD_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
  "RATE_LIMITED",
  "UNKNOWN_OUTCOME",
  "NOT_IMPLEMENTED",
  "INTERNAL_ERROR",
  "DEPENDENCY_UNAVAILABLE",
  "AUDIT_CAPACITY_EXCEEDED",
  "CREDENTIAL_WITHDRAWAL_IN_PROGRESS",
  "CREDENTIAL_ISSUANCE_FAILED",
  "CREDENTIAL_TOKEN_UNSETTLED",
  "REPOSITORY_GIT_SENDER_UNQUALIFIED",
  "REPOSITORY_GIT_PROFILE_UNSUPPORTED",
  "SERVICE_ACCOUNT_DRIVER_NOT_CONFIGURED",
  "REPOSITORY_OPTIONS_UNAVAILABLE",
  "MODEL_DISCOVERY_CREDENTIALS_REJECTED",
  "MODEL_DISCOVERY_RATE_LIMITED",
  "MODEL_DISCOVERY_UNAVAILABLE",
  "MODEL_DISCOVERY_INVALID_RESPONSE",
  "PLUGIN_DISCOVERY_CREDENTIALS_REJECTED",
  "PLUGIN_DISCOVERY_RATE_LIMITED",
  "PLUGIN_DISCOVERY_UNAVAILABLE",
  "PLUGIN_DISCOVERY_INVALID_RESPONSE",
  "CHANNEL_DIRECTORY_CREDENTIALS_REJECTED",
  "CHANNEL_DIRECTORY_MISSING_SCOPE",
  "CHANNEL_DIRECTORY_RATE_LIMITED",
  "CHANNEL_DIRECTORY_INVALID_RESPONSE",
  "CHANNEL_DIRECTORY_UNAVAILABLE",
  "CHANNEL_CREDENTIAL_ROLE_MISMATCH",
  "CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED",
  "CHANNEL_CREDENTIAL_UNAVAILABLE",
  "CHANNEL_CREDENTIAL_BINDING_REQUIRED",
  "RUNTIME_LOGS_CURSOR_INVALID",
  "RUNTIME_LOGS_POD_INVALID",
  "RUNTIME_LOGS_SOURCE_UNAVAILABLE",
  "NATIVE_ADMIN_RETURN_RATE_LIMITED",
  "RUNTIME_LOGS_RATE_LIMITED",
  "RUNTIME_LOGS_CLUSTER_RBAC",
  "RUNTIME_LOGS_SANDBOX_NOT_FOUND",
  "RUNTIME_LOGS_UNAVAILABLE",
  "RUNTIME_LOGS_AUDIT_UNAVAILABLE",
  "RUNTIME_LOGS_TIMEOUT",
  "RUNTIME_CREDENTIALS_CLUSTER_RBAC",
] as const);

export const ErrorDetail = Type.Object(
  {
    message: Type.Optional(Type.String({ maxLength: 512 })),
    path: Type.String({
      maxLength: 512,
      pattern: "^(?:/(?:[^~/]|~0|~1)*)*$",
    }),
    code: Type.Union([
      Type.Literal("REQUIRED"),
      Type.Literal("UNKNOWN_FIELD"),
      Type.Literal("INVALID_TYPE"),
      Type.Literal("INVALID_FORMAT"),
      Type.Literal("INVALID_VALUE"),
      Type.Literal("TOO_LONG"),
      Type.Literal("TOO_DEEP"),
      Type.Literal("INVALID_RANGE"),
      Type.Literal("OUTSIDE_CEILING"),
    ]),
  },
  { additionalProperties: false },
);

export const ErrorResponse = Type.Object(
  {
    error: Type.Object(
      {
        code: Type.Union([
          Type.Literal("INVALID_REQUEST"),
          Type.Literal("UNAUTHENTICATED"),
          Type.Literal("FORBIDDEN"),
          Type.Literal("NOT_FOUND"),
          Type.Literal("METHOD_NOT_ALLOWED"),
          Type.Literal("INSTALLATION_EXISTS"),
          Type.Literal("RESOURCE_CONFLICT"),
          Type.Literal("AGENT_DELETING"),
          Type.Literal("NAMESPACE_NOT_READY"),
          Type.Literal("NAMESPACE_NOT_EMPTY"),
          Type.Literal("PAYLOAD_TOO_LARGE"),
          Type.Literal("UNSUPPORTED_MEDIA_TYPE"),
          Type.Literal("RATE_LIMITED"),
          Type.Literal("UNKNOWN_OUTCOME"),
          Type.Literal("NOT_IMPLEMENTED"),
          Type.Literal("INTERNAL_ERROR"),
          Type.Literal("DEPENDENCY_UNAVAILABLE"),
          Type.Literal("AUDIT_CAPACITY_EXCEEDED"),
          Type.Literal("CREDENTIAL_WITHDRAWAL_IN_PROGRESS", {
            description:
              "Only credential withdrawal work still queued or running for an Agent revision that held the source keeps it from being deleted.",
          }),
          Type.Literal("CREDENTIAL_ISSUANCE_FAILED", {
            description:
              "Initial token issuance failed before any Credential Source was saved. Correct the configuration and retry registration.",
          }),
          Type.Literal("CREDENTIAL_TOKEN_UNSETTLED", {
            description:
              "A provider token issued for the source may still be valid after a lost issue or revocation outcome; retry the deletion after the time in the message.",
          }),
          Type.Literal("REPOSITORY_GIT_SENDER_UNQUALIFIED", {
            description:
              "Deploy is refused because the selected Credential Proxy has no qualified enforcement for the Agent's git-write repository binding; the version could never start.",
          }),
          Type.Literal("REPOSITORY_GIT_PROFILE_UNSUPPORTED", {
            description:
              "Deploy is refused because the selected Credential Proxy delivers repository Git only for github-repository bindings, or one git-write or github-installation binding; git-read, git-full or several bindings that are not all github-repository could never start.",
          }),
          Type.Literal("SERVICE_ACCOUNT_DRIVER_NOT_CONFIGURED", {
            description:
              "The Installation has no ChatGPT Backend, so service-account credentials cannot be issued, used for Harness authentication, or revoked to delete their account.",
          }),
          Type.Literal("REPOSITORY_OPTIONS_UNAVAILABLE", {
            description:
              "Only repository-option discovery is unavailable after Agent create authorization. An Agent without repository bindings may be submitted and is authorized again. Other dependency failures do not carry this meaning.",
          }),
          Type.Literal("MODEL_DISCOVERY_CREDENTIALS_REJECTED"),
          Type.Literal("MODEL_DISCOVERY_RATE_LIMITED"),
          Type.Literal("MODEL_DISCOVERY_UNAVAILABLE"),
          Type.Literal("MODEL_DISCOVERY_INVALID_RESPONSE"),
          Type.Literal("PLUGIN_DISCOVERY_CREDENTIALS_REJECTED"),
          Type.Literal("PLUGIN_DISCOVERY_RATE_LIMITED"),
          Type.Literal("PLUGIN_DISCOVERY_UNAVAILABLE"),
          Type.Literal("PLUGIN_DISCOVERY_INVALID_RESPONSE"),
          Type.Literal("CHANNEL_DIRECTORY_CREDENTIALS_REJECTED"),
          Type.Literal("CHANNEL_DIRECTORY_MISSING_SCOPE"),
          Type.Literal("CHANNEL_DIRECTORY_RATE_LIMITED"),
          Type.Literal("CHANNEL_DIRECTORY_INVALID_RESPONSE"),
          Type.Literal("CHANNEL_DIRECTORY_UNAVAILABLE"),
          Type.Literal("CHANNEL_CREDENTIAL_ROLE_MISMATCH"),
          Type.Literal("CHANNEL_CREDENTIAL_CREDENTIALS_REJECTED"),
          Type.Literal("CHANNEL_CREDENTIAL_UNAVAILABLE"),
          Type.Literal("CHANNEL_CREDENTIAL_BINDING_REQUIRED"),
          Type.Literal("RUNTIME_LOGS_CURSOR_INVALID"),
          Type.Literal("RUNTIME_LOGS_POD_INVALID"),
          Type.Literal("RUNTIME_LOGS_SOURCE_UNAVAILABLE"),
          Type.Literal("NATIVE_ADMIN_RETURN_RATE_LIMITED"),
          Type.Literal("RUNTIME_LOGS_RATE_LIMITED"),
          Type.Literal("RUNTIME_LOGS_CLUSTER_RBAC"),
          Type.Literal("RUNTIME_LOGS_SANDBOX_NOT_FOUND"),
          Type.Literal("RUNTIME_LOGS_UNAVAILABLE"),
          Type.Literal("RUNTIME_LOGS_AUDIT_UNAVAILABLE"),
          Type.Literal("RUNTIME_LOGS_TIMEOUT"),
          Type.Literal("RUNTIME_CREDENTIALS_CLUSTER_RBAC"),
        ]),
        message: Type.String({ minLength: 1, maxLength: 256 }),
        reason: Type.Optional(
          Type.Union(
            [
              Type.Literal("revision_unavailable", {
                description: "The audit event's Agent revision cannot serve a message lookup.",
              }),
              Type.Literal("message_unavailable", {
                description: "The linked message cannot be returned from chat history.",
              }),
            ],
            {
              description:
                "A 404 on audit message lookup identifies whether the Agent revision or the linked message is unavailable.",
            },
          ),
        ),
        details: Type.Optional(Type.Array(ErrorDetail, { maxItems: 32 })),
        remainingResources: Type.Optional(
          Type.Array(
            Type.Object(
              {
                kind: Type.String({ minLength: 1, maxLength: 64 }),
                count: Type.Integer({ minimum: 0 }),
                ids: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 20 }),
              },
              { additionalProperties: false },
            ),
            {
              maxItems: 7,
              description:
                "Present for NAMESPACE_NOT_EMPTY. Each remaining resource kind reports its total count and up to 20 IDs, only of resources the caller can read. Pending Agent provisioning has no resource IDs. Remove the listed resources and retry to discover any others.",
            },
          ),
        ),
      },
      { additionalProperties: false },
    ),
    meta: Meta,
  },
  { $id: "ErrorResponse", additionalProperties: false },
);

export type InstallationId = Type.Static<typeof InstallationId>;
export type NamespaceId = Type.Static<typeof NamespaceId>;
export type ConfigurationId = Type.Static<typeof ConfigurationId>;
export type ServiceAccountId = Type.Static<typeof ServiceAccountId>;
export type IAMRoleId = Type.Static<typeof IAMRoleId>;
export type IAMAccessBindingId = Type.Static<typeof IAMAccessBindingId>;
export type IAMServicePrincipalId = Type.Static<typeof IAMServicePrincipalId>;
export type ConfigurationGeneration = Type.Static<typeof ConfigurationGeneration>;
export type AgentId = Type.Static<typeof AgentId>;
export type McpDiscoveryConnection = Readonly<Type.Static<typeof mcpDiscoveryConnection>>;
export type DiscoverAgentPluginsBody = Type.Static<typeof DiscoverAgentPluginsBody>;
export type DiscoverAgentPluginDetailsBody = Type.Static<typeof DiscoverAgentPluginDetailsBody>;
export type DiscoverSavedAgentPluginsBody = Type.Static<typeof DiscoverSavedAgentPluginsBody>;
export type DiscoverSavedAgentPluginDetailsBody = Type.Static<
  typeof DiscoverSavedAgentPluginDetailsBody
>;
export type RevisionId = Type.Static<typeof RevisionId>;
export type AuditId = Type.Static<typeof AuditId>;
export type RequestId = Type.Static<typeof RequestId>;
export type BackendId = Type.Static<typeof BackendId>;
export type Timestamp = Type.Static<typeof Timestamp>;
export type Name = Type.Static<typeof Name>;
export type Meta = Type.Static<typeof Meta>;
export type NamedResourceBody = Type.Static<typeof NamedResourceBody>;
export type EmptyQuery = Type.Static<typeof EmptyQuery>;
export type NamespaceParams = Type.Static<typeof NamespaceParams>;
export type ConfigurationParams = Type.Static<typeof ConfigurationParams>;
export type ServiceAccountParams = Type.Static<typeof ServiceAccountParams>;
export type IAMRoleParams = Type.Static<typeof IAMRoleParams>;
export type IAMAccessBindingParams = Type.Static<typeof IAMAccessBindingParams>;
export type IAMServicePrincipalParams = Type.Static<typeof IAMServicePrincipalParams>;
export type AgentParams = Type.Static<typeof AgentParams>;
export type RevisionParams = Type.Static<typeof RevisionParams>;
export type DeploymentParams = Type.Static<typeof DeploymentParams>;
export type ServiceAccountDeleteQuery = Type.Static<typeof ServiceAccountDeleteQuery>;
export type AgentRuntimeLogsQuery = Type.Static<typeof AgentRuntimeLogsQuery>;
export type AgentRevisionListQuery = Type.Static<typeof AgentRevisionListQuery>;
export type WorkspaceFileName = Type.Static<typeof WorkspaceFileName>;
export type AgentRuntimeCredentialsBody = Type.Static<typeof AgentRuntimeCredentialsBody>;
export type WorkspaceFileParams = Type.Static<typeof WorkspaceFileParams>;
export type CreateIAMRoleBody = Type.Static<typeof CreateIAMRoleBody>;
export type CreateIAMAccessBindingBody = Type.Static<typeof CreateIAMAccessBindingBody>;
export type CreateIAMServicePrincipalBody = Type.Static<typeof CreateIAMServicePrincipalBody>;
export type ConfigurationValues = Type.Static<typeof ConfigurationValues>;
export type CreateConfigurationBody = Type.Static<typeof CreateConfigurationBody>;
export type UpdateConfigurationBody = Type.Static<typeof UpdateConfigurationBody>;
export type CreateServiceAccountBody = Type.Static<typeof CreateServiceAccountBody>;
export type CreateServiceAccountCredentialBody = Type.Static<
  typeof CreateServiceAccountCredentialBody
>;
export type CreateAgentBody = Type.Static<typeof CreateAgentBody>;
export type ProvisionAgentBody = Type.Static<typeof ProvisionAgentBody>;
export type GatewayImportProvisionBody = Type.Static<typeof GatewayImportProvisionBody>;
export type UpdateAgentBody = Type.Static<typeof UpdateAgentBody>;
export type ChannelDirectoryLookupBody = Type.Static<typeof ChannelDirectoryLookupBody>;
export type UpdateWorkspaceFileBody = Type.Static<typeof UpdateWorkspaceFileBody>;
export type AgentCredentialSourceParams = Type.Static<typeof AgentCredentialSourceParams>;
export type ErrorDetail = Type.Static<typeof ErrorDetail>;
export type ErrorResponse = Type.Static<typeof ErrorResponse>;
export type ErrorCode = (typeof ERROR_CODES)[number];
export type ErrorDetailCode = (typeof ERROR_DETAIL_CODES)[number];

// One object shape, so a bad field gets one error at its own path rather than one per
// variable kind. Preset admission checks that a default matches its declared type.
export const PresetVariableSchema = Type.Object(
  {
    type: Type.Union([Type.Literal("string"), Type.Literal("number"), Type.Literal("boolean")]),
    description: Type.Optional(Type.String()),
    default: Type.Optional(
      Type.Union([Type.String(), Type.Number(), Type.Boolean()], {
        description: "A value of the declared type.",
      }),
    ),
  },
  { additionalProperties: false },
);

export const PresetTemplateSchema = Type.Object(
  {
    variables: Type.Optional(
      Type.Record(Type.String({ pattern: "^[A-Za-z_][A-Za-z0-9_]*$" }), PresetVariableSchema),
    ),
    agent: Type.Optional(
      Type.Object(
        {
          ...Object.fromEntries(
            [
              "name",
              "executionMode",
              "backendId",
              "harnessAuth",
              "credentialSources",
              "plugins",
              "pluginApprovers",
              "repositoryAccess",
            ].map((key) => [key, Type.Optional(Type.Ref("SafeJsonValue"))]),
          ),
          initialWorkspaceFiles: Type.Optional(CreateAgentBody.properties.initialWorkspaceFiles),
        },
        { additionalProperties: false },
      ),
    ),
    configuration: Type.Optional(
      Type.Object(
        {
          values: Type.Optional(ConfigurationValues),
          secretBindings: Type.Optional(
            Type.Object(
              {},
              {
                additionalProperties: Type.Ref("SafeJsonValue"),
                description:
                  "Same-Namespace Credential Source bindings. Reference fields may use {{ vars.name }}.",
              },
            ),
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  {
    additionalProperties: false,
    description:
      "Reusable partial Agent launch settings. Scalar values may use {{ vars.name }}. Admission validates template syntax and credential boundaries. Ordinary creation APIs validate concrete launch settings.",
  },
);

export const CreatePresetBody = Type.Object(
  { name: Name, template: PresetTemplateSchema },
  { additionalProperties: false },
);
export const UpdatePresetBody = Type.Object(
  { name: Type.Optional(Name), template: Type.Optional(PresetTemplateSchema) },
  { additionalProperties: false, minProperties: 1 },
);

export type FirstDeploymentIntent = Type.Static<typeof FirstDeploymentIntent>;
export type AgentStopQuery = Type.Static<typeof AgentStopQuery>;
