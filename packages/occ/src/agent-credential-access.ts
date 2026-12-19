import { validatePluginCredentialSources } from "./agent-plugin-validation.ts";
import {
  describePluginBindings,
  publicMcpEndpoints,
  pluginSourceIds,
  type SelectedPluginBinding,
} from "./plugin-credential-bindings.ts";
import {
  MAX_AGENT_CREDENTIAL_SOURCES,
  isAllowedDirectCredentialEnvironment,
  isAuthorizationCodeTemplate,
  isDirectTemplateDnsHost,
  pathCovered,
  isStandardHttpMethod,
  normalizeOpenClawConfigEnvironmentKey,
  type AccessBinding,
  type Agent,
  type AgentCredentialSourceBinding,
  type ComputeDriver,
  modelProviderRequestApproved,
  type ConnectionEndpoint,
  type ConnectionTemplate,
  type ConnectionTemplateVersion,
  type CredentialSource,
  type CredentialSourceReference,
  type CredentialSourceSnapshot,
  type HarnessAuthBinding,
  type PluginReleaseMap,
  type OAuthConnectionTemplateVersion,
  type PluginCredentialTemplate,
  type PluginDriver,
  type PluginDeploymentDescription,
  type RevisionHarnessDescriptor,
  type SandboxDriver,
  type SecretBindings,
  type StandardHttpMethod,
} from "@openclaw-enterprise/contracts";
import { immutableCopy, isNonEmptyString } from "@openclaw-enterprise/utils";
import type { ControllerAuthority } from "./controller-authority.ts";
import {
  AgentCredentialSourceBindingError,
  DependencyUnavailableError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import { providerTemplateApproved } from "./model-provider-operations.ts";
import { mcpDestinations, selectedMcpServers, templateSourceType } from "./oauth-template.ts";
import { iamPolicyOperation, type IAMPolicyOperations } from "./iam-policy-operations.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import type { ConnectionTemplateReadRepository } from "./ports/connection-templates.ts";

/** The Template reads that qualify a template-associated Source. */
export interface DirectTemplateReads {
  readonly credentialClients: Pick<PlatformReadView["credentialClients"], "find">;
  readonly connectionTemplates: Pick<
    ConnectionTemplateReadRepository,
    "findConnectionTemplate" | "findOAuthConnectionTemplateVersion"
  >;
}

type CredentialPurpose = "direct" | "model" | "plugin";

/** Intersect the signing approval and the current Template, never their union.
 * A subtree can narrow to a child path in either version. */
function signingDestinations(
  current: readonly ConnectionEndpoint[],
  approved: readonly ConnectionEndpoint[],
  purpose: CredentialPurpose,
) {
  if (purpose === "direct" && [...current, ...approved].some((row) => !row.methods)) {
    throw new ResourceStateConflictError(
      "Direct attachment requires explicit methods in both Template versions.",
    );
  }
  const destinations: ConnectionEndpoint[] = [];
  const httpOnly: ConnectionEndpoint[] = [];
  for (const row of current) {
    for (const original of approved) {
      if (row.host !== original.host || row.port !== original.port) {
        continue;
      }
      let path = row.path;
      if (!pathCovered(path, original.path)) {
        if (!pathCovered(original.path, path)) {
          continue;
        }
        path = original.path;
      }
      const approvedMethods = original.methods;
      // Omission delegates to the Plugin's HTTP declarations, not to MCP or inference.
      if (!approvedMethods || !row.methods) {
        if (purpose === "plugin") {
          httpOnly.push({ ...(row.methods ? row : original), path });
        }
        continue;
      }
      const methods = row.methods.filter((method) => approvedMethods.includes(method));
      if (methods.length) {
        destinations.push({ ...row, path, methods });
      }
    }
  }
  if (!destinations.length && !httpOnly.length) {
    throw new ResourceStateConflictError(
      "The signing Client and current Template approve no common requests.",
    );
  }
  return {
    destinations,
    ...(httpOnly.length && { httpDestinations: [...destinations, ...httpOnly] }),
  };
}

interface DirectDestination {
  readonly host: string;
  readonly port: 443;
  readonly method: StandardHttpMethod;
  readonly path: string;
}

export interface DirectTemplateCredentialBinding {
  readonly environment: string;
  readonly destinations: readonly DirectDestination[];
  readonly source: Readonly<CredentialSource>;
  readonly template: ConnectionTemplateVersion;
}

/** Validate once when binding the Source and retain the exact HTTP tuples for admission. */
function directTemplateDestinations(
  template: ConnectionTemplateVersion,
): readonly DirectDestination[] {
  if (template.mode === "oauth" && template.oauthMetadata.setup !== "manual") {
    throw new ResourceStateConflictError(
      "Direct Credential Source attachment does not support MCP discovery Connection Templates.",
    );
  }
  if (isAuthorizationCodeTemplate(template) && !template.oauthMetadata.configured) {
    throw new ResourceStateConflictError(
      "Direct OAuth Credential Sources require a configured manual Connection Template.",
    );
  }
  const invalidDestination =
    "Direct credentials require DNS hostnames on port 443 with canonical HTTP paths and explicit standard HTTP methods.";
  // Template storage already guarantees unique routes and canonical paths for explicit methods.
  const destinations: DirectDestination[] = [];
  for (const { host, port, path, methods } of template.destinations) {
    // The Sandbox matches decoded request paths, so a rule with a percent-escape never matches.
    if (path.includes("%")) {
      throw new ResourceStateConflictError(
        "Direct credential Sources require Template paths without percent-escapes (%).",
      );
    }
    if (!isDirectTemplateDnsHost(host) || port !== 443 || !methods?.length) {
      throw new ResourceStateConflictError(invalidDestination);
    }
    for (const method of methods) {
      if (!isStandardHttpMethod(method)) {
        throw new ResourceStateConflictError(invalidDestination);
      }
      destinations.push({ host, port, method, path });
    }
  }
  return destinations;
}

interface AgentCredentialAccessDependencies {
  readonly authority: Pick<
    ControllerAuthority,
    "authorize" | "authorizeAgentPrincipal" | "authorizationDecision"
  >;
  readonly iamPolicy: Pick<IAMPolicyOperations, "iamPolicyDriver" | "occBindingDriver">;
  readonly installationId: string;
  readonly timestamp: () => string;
  readonly requireTokenServiceOwner: (instanceId: string) => void;
}

export function parseAgentCredentialSources(
  value: unknown,
): readonly AgentCredentialSourceBinding[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const seen = new Set<string>();
  const seenEnvironments = new Set<string>();
  if (!Array.isArray(value) || value.length > MAX_AGENT_CREDENTIAL_SOURCES) {
    throw new AgentCredentialSourceBindingError("The Agent credential sources are invalid.");
  }
  return Object.freeze(
    value.map((entry: unknown) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new AgentCredentialSourceBindingError("The Agent credential sources are invalid.");
      }
      const record = entry as Record<string, unknown>;
      const keys = Object.keys(record);
      if (
        keys.some((key) => key !== "sourceId" && key !== "environment") ||
        !isNonEmptyString(record.sourceId) ||
        seen.has(record.sourceId)
      ) {
        throw new AgentCredentialSourceBindingError("The Agent credential sources are invalid.");
      }
      const sourceId = record.sourceId;
      seen.add(sourceId);
      if (record.environment !== undefined) {
        if (
          typeof record.environment !== "string" ||
          !isAllowedDirectCredentialEnvironment(record.environment)
        ) {
          throw new AgentCredentialSourceBindingError("The Agent credential sources are invalid.");
        }
        const expanded = [
          record.environment,
          ...normalizeOpenClawConfigEnvironmentKey(record.environment),
        ];
        if (expanded.some((name) => seenEnvironments.has(name))) {
          throw new AgentCredentialSourceBindingError("The Agent credential sources are invalid.");
        }
        for (const name of expanded) {
          seenEnvironments.add(name);
        }
        return Object.freeze({ sourceId, environment: record.environment });
      }
      return Object.freeze({ sourceId });
    }),
  );
}

/** `credentialSources` lists every source; `harnessAuth` names the one the Harness uses. */
export function assertHarnessSourceListed(
  bindings: readonly AgentCredentialSourceBinding[],
  harnessAuth: HarnessAuthBinding | null | undefined,
): void {
  if (
    harnessAuth?.method === "credential_source" &&
    !bindings.some(({ sourceId }) => sourceId === harnessAuth.sourceId)
  ) {
    throw new AgentCredentialSourceBindingError();
  }
}

function agentOperateSources(
  agent: Readonly<Agent>,
  secretBindings: SecretBindings,
  pluginBindings: readonly SelectedPluginBinding[],
) {
  const referenced = new Map<string, CredentialSourceReference>();
  const add = (kind: CredentialSourceReference["kind"], id: string): void => {
    referenced.set(`${kind}\u0000${id}`, { kind, namespaceId: agent.namespaceId, id });
  };
  for (const binding of Object.values(secretBindings)) {
    add(binding.source.kind, binding.source.id);
  }
  if (agent.harnessAuth?.method === "credential_source") {
    add("credential_source", agent.harnessAuth.sourceId);
  }
  if (agent.networkProxy?.credentialSourceId !== undefined) {
    add("credential_source", agent.networkProxy.credentialSourceId);
  }
  for (const { sourceId } of agent.credentialSources ?? []) {
    add("credential_source", sourceId);
  }
  for (const id of pluginSourceIds(pluginBindings)) {
    add("credential_source", id);
  }
  return referenced.values();
}

export async function qualifyStaticModelTemplate(
  state: PlatformReadView,
  namespaceId: string,
  templateId: string,
): Promise<ConnectionTemplateVersion> {
  const template = await state.connectionTemplates.findConnectionTemplate(templateId);
  if (
    !template ||
    (template.namespaceId !== undefined && template.namespaceId !== namespaceId) ||
    template.current.mode !== "static"
  ) {
    throw new ResourceStateConflictError(
      "The Harness credential source requires an approved Static Template in this Namespace.",
    );
  }
  return template.current;
}

export function createAgentCredentialAccess({
  authority,
  iamPolicy,
  installationId,
  timestamp,
  requireTokenServiceOwner,
}: AgentCredentialAccessDependencies) {
  function authorizeSourceOperate(principalId: string, namespaceId: string, sourceId: string) {
    return authority.authorize(principalId, "operate", {
      kind: "credential_source",
      namespaceId,
      id: sourceId,
    });
  }

  /**
   * `operate` on each source an Agent already binds, so an update cannot swap out or drop a
   * source the caller may not use. It reads no record, so it answers the same whether or not the
   * source still exists or is ready.
   */
  async function authorizeBoundCredentialSources(
    principalId: string,
    namespaceId: string,
    bindings: readonly AgentCredentialSourceBinding[],
  ): Promise<void> {
    for (const { sourceId } of bindings) {
      await authorizeSourceOperate(principalId, namespaceId, sourceId);
    }
  }

  /**
   * Namespace lock serializes binding, source deletion, and admission. The listing rule is
   * checked after every source authorization and lookup, so it never answers before a 403.
   */
  async function authorizeAgentCredentialSources(
    state: PlatformUnitOfWork,
    principalId: string,
    namespaceId: string,
    bindings: readonly AgentCredentialSourceBinding[],
    harnessAuth: HarnessAuthBinding | null | undefined,
    lockedModelSource?: Readonly<CredentialSource>,
  ): Promise<{
    readonly sources: readonly CredentialSource[];
    readonly directBindings: readonly DirectTemplateCredentialBinding[];
  }> {
    // Authorize operate on every referenced Source before locking or inspecting any metadata,
    // so a 403 always takes precedence over 400/404/409 validation errors on other entries.
    for (const { sourceId } of bindings) {
      await authorizeSourceOperate(principalId, namespaceId, sourceId);
    }
    return qualifyAttachedSources(state, namespaceId, bindings, harnessAuth, async (sourceId) =>
      lockedModelSource?.id === sourceId
        ? lockedModelSource
        : state.credentialSources.lockCredentialSource(namespaceId, sourceId),
    );
  }

  // Policy edits evaluate the constraints of the Agent's existing selections. This read
  // grants no Source access. Deployment locks the Sources and checks both principals.
  function networkPolicySources(state: PlatformReadView, agent: Readonly<Agent>) {
    return qualifyAttachedSources(
      state,
      agent.namespaceId,
      agent.credentialSources ?? [],
      agent.harnessAuth,
      (id) => state.credentialSources.findCredentialSource(agent.namespaceId, id),
    );
  }

  async function qualifyAttachedSources(
    state: PlatformReadView,
    namespaceId: string,
    bindings: readonly AgentCredentialSourceBinding[],
    harnessAuth: HarnessAuthBinding | null | undefined,
    find: (id: string) => Promise<Readonly<CredentialSource> | undefined>,
  ) {
    const sources: CredentialSource[] = [];
    const directBindings: DirectTemplateCredentialBinding[] = [];
    for (const binding of bindings) {
      const { sourceId, environment } = binding;
      const source = await find(sourceId);
      if (source === undefined || source.state !== "ready") {
        throw new ScopeViolationError(
          "The credential source is unavailable in the exact Namespace.",
        );
      }
      requireTokenServiceOwner(source.tokenServiceInstanceId);
      if (source.type === "github-app-installation") {
        if (environment !== undefined) {
          throw new AgentCredentialSourceBindingError(
            "A GitHub App credential source cannot specify a custom environment variable.",
          );
        }
        sources.push(source);
        continue;
      }
      const isModelSource =
        harnessAuth?.method === "credential_source" && harnessAuth.sourceId === source.id;
      if (isModelSource) {
        if (environment !== undefined) {
          throw new AgentCredentialSourceBindingError(
            "The Harness authentication credential source cannot specify a custom environment variable.",
          );
        }
        // Saved model selection checks OAuth consent against the exact inference
        // request. Do not project the Template's other destinations as direct grants.
        if (source.type === "static" && source.connectionTemplateId !== undefined) {
          await qualifyStaticModelTemplate(state, namespaceId, source.connectionTemplateId);
        }
      } else if (source.connectionTemplateId !== undefined) {
        if (environment === undefined) {
          throw new AgentCredentialSourceBindingError(
            "A direct template-associated credential source requires an environment variable.",
          );
        }
        const { template } = await qualifyAssociatedTemplate(state, namespaceId, source, "direct");
        directBindings.push({
          environment,
          source,
          template: template.current,
          destinations: directTemplateDestinations(template.current),
        });
      } else {
        if (environment !== undefined) {
          throw new AgentCredentialSourceBindingError(
            "Only direct template-associated credential sources may specify an environment variable.",
          );
        }
        throw new ResourceStateConflictError(
          "This TokenService source must authenticate the selected Agent Harness.",
        );
      }
      sources.push(source);
    }
    assertHarnessSourceListed(bindings, harnessAuth);
    return { sources, directBindings };
  }

  /** An unrelated draft edit retains staged placement only while the Agent can use every selected Source. */
  async function savedStagedPluginIds(
    state: PlatformUnitOfWork,
    agent: Readonly<Agent>,
    bindings: readonly SelectedPluginBinding[],
  ): Promise<ReadonlySet<string>> {
    const staged = new Set(bindings.map(({ pluginId }) => pluginId));
    for (const { pluginId, sourceId } of bindings) {
      const { decision } = await authority.authorizationDecision(
        agent.servicePrincipalId,
        "operate",
        {
          kind: "credential_source",
          namespaceId: agent.namespaceId,
          id: sourceId,
        },
      );
      if (!decision.allowed) {
        staged.delete(pluginId);
        continue;
      }
      const source = await state.credentialSources.findCredentialSource(
        agent.namespaceId,
        sourceId,
      );
      if (
        source === undefined ||
        source.state !== "ready" ||
        source.connectionTemplateId === undefined
      ) {
        staged.delete(pluginId);
        continue;
      }
      try {
        requireTokenServiceOwner(source.tokenServiceInstanceId);
      } catch (error) {
        if (!(error instanceof DependencyUnavailableError)) {
          throw error;
        }
        staged.delete(pluginId);
      }
    }
    return staged;
  }

  /** Shared metadata and consent qualification for template-associated TokenService Sources. */
  async function qualifyAssociatedTemplate(
    state: DirectTemplateReads,
    namespaceId: string,
    source: Readonly<CredentialSource>,
    purpose: CredentialPurpose,
  ): Promise<{
    readonly template: Readonly<ConnectionTemplate>;
    readonly consent?: OAuthConnectionTemplateVersion;
  }> {
    const label = purpose === "plugin" ? "Plugin" : purpose;
    if (source.namespaceId !== namespaceId || source.state !== "ready") {
      throw new ResourceStateConflictError(
        `The ${label} connection requires a ready TokenService Source.`,
      );
    }
    requireTokenServiceOwner(source.tokenServiceInstanceId);
    if (source.connectionTemplateId === undefined) {
      throw new ResourceStateConflictError(
        `The ${label} Source requires an associated Connection Template.`,
      );
    }
    const template = await state.connectionTemplates.findConnectionTemplate(
      source.connectionTemplateId,
    );
    if (!template || (template.namespaceId !== undefined && template.namespaceId !== namespaceId)) {
      throw new ResourceStateConflictError(
        `The ${label} Source's Connection Template is unavailable.`,
      );
    }
    const current = template.current;
    if (source.type !== "oauth2-refresh-token") {
      if (templateSourceType(current) !== source.type) {
        throw new ResourceStateConflictError(
          `The ${label} Source and its Connection Template must use the same authentication method.`,
        );
      }
      if (
        source.type === "oauth2-jwt-bearer" &&
        source.connectionTemplateVersion !== current.version
      ) {
        const client = await state.credentialClients.find(source.credentialClientId);
        if (client?.kind !== "oauth2-signing") {
          throw new ResourceStateConflictError("The signing Client is unavailable.");
        }
        const routes = signingDestinations(
          current.destinations,
          client.template.destinations,
          purpose,
        );
        return { template: { ...template, current: { ...current, ...routes } } };
      }
      return { template };
    }
    if (
      !isAuthorizationCodeTemplate(current) ||
      source.consent.kind !== "connection_template" ||
      source.consent.revocationRequestedBy !== undefined ||
      source.consent.revokedAt !== undefined
    ) {
      throw new ResourceStateConflictError(
        `The ${label} Source requires active consent for an OAuth Connection Template.`,
      );
    }
    const consent =
      current.version === source.consent.version
        ? current
        : await state.connectionTemplates.findOAuthConnectionTemplateVersion(
            template.id,
            source.consent.version,
          );
    if (!consent) {
      throw new ResourceStateConflictError(
        `The ${label} Source's original OAuth consent version is unavailable.`,
      );
    }
    if (!consent.oauthMetadata.configured) {
      throw new ResourceStateConflictError(
        `Reconnect the ${label} Source using a configured OAuth Connection Template.`,
      );
    }
    if (
      current.oauthMetadata.setup !== consent.oauthMetadata.setup ||
      current.oauthMetadata.issuer !== consent.oauthMetadata.issuer ||
      current.oauthMetadata.tokenUrl !== consent.oauthMetadata.tokenUrl
    ) {
      throw new ResourceStateConflictError(
        `Reconnect the ${label} Source after its OAuth setup, issuer, or token endpoint changes.`,
      );
    }
    return { template, consent };
  }

  /**
   * Whether the Template checks of a direct binding accept this Source today. A list passes a
   * view that shares Template reads between its Sources.
   */
  async function directTemplateCapable(
    state: DirectTemplateReads,
    source: Readonly<CredentialSource>,
  ): Promise<boolean> {
    try {
      const { template } = await qualifyAssociatedTemplate(
        state,
        source.namespaceId,
        source,
        "direct",
      );
      directTemplateDestinations(template.current);
      return true;
    } catch (error) {
      if (
        error instanceof ResourceStateConflictError ||
        error instanceof DependencyUnavailableError
      ) {
        return false;
      }
      throw error;
    }
  }

  /** One recipient check for discovery, draft selection and deployment. */
  async function selectedModelProvider(
    state: PlatformReadView,
    id: string | undefined,
    source: Readonly<CredentialSource> | undefined,
    plannedApiKey = false,
  ) {
    if (id === undefined) {
      if (source?.type === "oauth2-jwt-bearer" || source?.type === "gcp-workload-identity") {
        throw new ResourceStateConflictError(
          "To use this service account for inference, select a Model Provider.",
        );
      }
      if (
        source?.type === "oauth2-refresh-token" &&
        source.consent.kind === "connection_template"
      ) {
        throw new ResourceStateConflictError("Select a Model Provider for this OAuth account.");
      }
      return undefined;
    }
    const provider = await state.modelProviders.findModelProvider(id);
    if (!provider) {
      throw new ResourceStateConflictError("The selected Model Provider is unavailable.");
    }
    if (plannedApiKey) {
      // Preflight has no Source yet. Saving the Agent checks the actual key's Template below.
      const templates = await state.connectionTemplates.listConnectionTemplates(
        provider.connectionTemplateIds,
      );
      const template = templates.find(
        (item) => item.current.mode === "static" && providerTemplateApproved(provider, item),
      );
      if (!template) {
        throw new ResourceStateConflictError(
          "An inline API key requires a Static Template that approves this Model Provider.",
        );
      }
      return { provider, template: template.current };
    }
    if (
      !source?.connectionTemplateId ||
      !provider.connectionTemplateIds.includes(source.connectionTemplateId)
    ) {
      throw new ResourceStateConflictError(
        "Choose a Credential Source from one of this Model Provider's Connection Templates.",
      );
    }
    const { template, consent } = await qualifyAssociatedTemplate(
      state,
      source.namespaceId,
      source,
      "model",
    );
    if (!providerTemplateApproved(provider, template)) {
      throw new ResourceStateConflictError(
        "The selected model route is not approved by the Harness credential source's Connection Template.",
      );
    }
    // An administrator can narrow a grant, but cannot redirect a connected account
    // to a new inference route that the owner never authorized.
    if (consent && !modelProviderRequestApproved(provider, consent)) {
      throw new ResourceStateConflictError(
        "Reconnect the model account to approve this inference request.",
      );
    }
    return { provider, template: template.current };
  }

  /** Qualify readable Plugin Source metadata without using its credential. */
  async function qualifyPluginCredentialSource(
    state: PlatformReadView,
    namespaceId: string,
    source: Readonly<CredentialSource>,
  ): Promise<PluginCredentialTemplate> {
    const { template, consent } = await qualifyAssociatedTemplate(
      state,
      namespaceId,
      source,
      "plugin",
    );
    const { current } = template;
    if (!isAuthorizationCodeTemplate(current) || current.oauthMetadata.setup !== "mcp_discovery") {
      return current;
    }
    const { oauthMetadata } = current;
    if (
      !consent?.oauthMetadata.mcp ||
      !oauthMetadata.mcp ||
      source.type !== "oauth2-refresh-token" ||
      source.consent.kind !== "connection_template"
    ) {
      throw new ResourceStateConflictError("The Plugin Source requires MCP consent.");
    }
    // A Template edit cannot extend an existing grant to a new destination.
    // Also honor removals and narrowed scope limits at the next admission.
    const { requestedScopes, grantedScopes } = source.consent;
    const original = selectedMcpServers(consent, requestedScopes) ?? [
      { ...consent.oauthMetadata.mcp, scopes: requestedScopes },
    ];
    const rows = oauthMetadata.mcpServers ?? [
      {
        ...oauthMetadata.mcp,
        scopes: oauthMetadata.scopes,
        requestedScopes: oauthMetadata.observed?.requestedScopes ?? [],
      },
    ];
    const approved = rows.filter((row) =>
      original.some((saved) => {
        if (row.serverUrl !== saved.serverUrl || row.resource !== saved.resource) {
          return false;
        }
        if (!oauthMetadata.mcpServers && !consent.oauthMetadata.mcpServers) {
          return true;
        }
        const scopes = saved.scopes.filter((scope) => requestedScopes.includes(scope));
        return (
          (scopes.length > 0 || !row.scopes.length) &&
          scopes.every(
            (scope) =>
              grantedScopes.includes(scope) && (!row.scopes.length || row.scopes.includes(scope)),
          ) &&
          row.requestedScopes.every((scope) => scopes.includes(scope))
        );
      }),
    );
    const primary = approved[0];
    if (!primary) {
      throw new ResourceStateConflictError(
        "The Plugin Source's MCP resource and server URL must match its original consent.",
      );
    }
    if (oauthMetadata.mcpServers) {
      return {
        ...current,
        oauthMetadata: {
          ...oauthMetadata,
          mcp: { serverUrl: primary.serverUrl, resource: primary.resource },
          mcpServers: approved,
        },
        destinations: mcpDestinations(current, approved),
      };
    }
    return current;
  }

  /** Authorize each reported Source and resolve the Template version for this admission. */
  async function authorizePluginCredentialSources(
    state: PlatformReadView,
    principalId: string,
    namespaceId: string,
    bindings: readonly SelectedPluginBinding[],
    resolveSource: (sourceId: string) => Promise<Readonly<CredentialSource> | undefined>,
    attached: readonly CredentialSource[] = [],
  ) {
    const sources = new Map(attached.map((source) => [source.id, source]));
    const templates = new Map<string, PluginCredentialTemplate>();
    for (const sourceId of pluginSourceIds(bindings)) {
      let source = sources.get(sourceId);
      if (source === undefined) {
        await authorizeSourceOperate(principalId, namespaceId, sourceId);
        source = await resolveSource(sourceId);
      }
      if (source === undefined) {
        continue;
      }
      templates.set(sourceId, await qualifyPluginCredentialSource(state, namespaceId, source));
      sources.set(sourceId, source);
    }
    return { sources: [...sources.values()], templates };
  }

  /** Freeze explicit and Plugin-selected Sources after checking the Agent principal's exact grants. */
  async function admitCredentialSources(
    state: PlatformUnitOfWork,
    principalId: string,
    agent: Readonly<Agent>,
    sandbox: SandboxDriver | undefined,
    driver: PluginDriver | undefined,
    harness: RevisionHarnessDescriptor,
    compute: ComputeDriver,
    selected: readonly SelectedPluginBinding[],
    releases?: PluginReleaseMap,
    modelSource?: Readonly<CredentialSource>,
    modelTemplate?: ConnectionTemplateVersion,
  ) {
    const explicit = agent.credentialSources ?? [];
    const auth = agent.harnessAuth;
    const modelOnly =
      auth?.method === "credential_source" &&
      explicit.every(({ sourceId }) => sourceId === auth.sourceId);
    if (sandbox === undefined && (selected.length > 0 || (!modelOnly && explicit.length > 0))) {
      throw new ResourceStateConflictError(
        "Agent credential sources require a selected Sandbox Driver.",
      );
    }
    const attached =
      explicit.length === 0
        ? { sources: [], directBindings: [] }
        : await authorizeAgentCredentialSources(
            state,
            principalId,
            agent.namespaceId,
            explicit,
            agent.harnessAuth,
            modelSource,
          );
    const directTemplates = new Map(
      attached.directBindings.map(({ source, template }) => [source.id, template]),
    );
    const plugin = await authorizePluginCredentialSources(
      state,
      principalId,
      agent.namespaceId,
      selected,
      (sourceId) => state.credentialSources.lockCredentialSource(agent.namespaceId, sourceId),
      attached.sources,
    );
    const { sources } = plugin;
    if (sources.length > MAX_AGENT_CREDENTIAL_SOURCES) {
      throw new ScopeViolationError("The Agent revision has too many credential sources.");
    }
    await validatePluginCredentialSources(
      driver,
      agent.plugins,
      sources,
      agent.harnessAuth,
      plugin.templates,
      releases,
    );
    const staged = selected.filter(({ sourceId }) => plugin.templates.has(sourceId));
    const descriptions =
      staged.length || driver?.describeDeployment
        ? await describePluginBindings(driver, agent.plugins, staged, sources, releases)
        : new Map<string, PluginDeploymentDescription>();
    const snapshots: CredentialSourceSnapshot[] = [];
    for (const source of sources) {
      const sourceId = source.id;
      await authority.authorizeAgentPrincipal(principalId, agent, "operate", {
        kind: "credential_source",
        namespaceId: agent.namespaceId,
        id: sourceId,
      });
      compute.validateHarnessCredentialSources?.(harness, [source]);
      const current =
        plugin.templates.get(sourceId) ??
        directTemplates.get(sourceId) ??
        (modelSource?.id === sourceId ? modelTemplate : undefined);
      snapshots.push({
        sourceId,
        tokenServiceInstanceId: source.tokenServiceInstanceId,
        sourceType: source.type,
        ...(current && {
          connectionTemplate: { id: current.templateId, version: current.version },
        }),
      });
    }
    // Recheck only after collecting every model, direct and Plugin version. Versions only advance,
    // and each locked Source keeps its Template alive through the foreign key. A match means
    // all versions were current between the two passes. Locking Templates here would invert
    // the order used by DELETE, which locks the Template before checking its Sources.
    const admittedTemplateVersions = [
      ...(modelTemplate ? [modelTemplate] : []),
      ...directTemplates.values(),
      ...plugin.templates.values(),
    ];
    const assertTemplatesCurrent = async (): Promise<void> => {
      const checked = new Map<string, number>();
      for (const { templateId, version } of admittedTemplateVersions) {
        if (!checked.has(templateId)) {
          const template = await state.connectionTemplates.findConnectionTemplate(templateId);
          if (template) {
            checked.set(templateId, template.current.version);
          }
        }
        if (checked.get(templateId) !== version) {
          throw new ResourceStateConflictError(
            "A Connection Template changed during deployment. Review the Agent before deploying.",
          );
        }
      }
    };
    await assertTemplatesCurrent();
    const templates = new Map<string, PluginCredentialTemplate>(plugin.templates);
    for (const [sourceId, template] of directTemplates) {
      templates.set(sourceId, template);
    }
    return {
      snapshots: immutableCopy(snapshots),
      // Public servers use existing network permissions and never require a credential proxy.
      publicEndpoints: [...descriptions.values()].flatMap(publicMcpEndpoints),
      descriptions: staged.length ? descriptions : new Map<string, PluginDeploymentDescription>(),
      templates,
      directBindings: attached.directBindings,
      assertTemplatesCurrent,
    };
  }

  /** Returns the AccessBindings it created; existing exact grants are kept. */
  async function ensureAgentOperateGrants(
    state: PlatformUnitOfWork,
    namespaceId: string,
    agent: Readonly<Agent>,
    sources: readonly CredentialSourceReference[],
  ): Promise<readonly Readonly<AccessBinding>[]> {
    const created: Readonly<AccessBinding>[] = [];
    if (sources.length === 0) {
      return created;
    }
    const driver = iamPolicy.iamPolicyDriver("createNamespaceAccessBinding");
    if (driver.namespacePolicyTransaction !== "platform-unit-of-work") {
      throw new DependencyUnavailableError(
        "The selected IAM Driver does not support provisioning policy transactions.",
      );
    }
    const resourceKind = "credential_source";
    const roleId = `role_${namespaceId}_agent_${resourceKind}_operate`;
    const existingRole = await state.iamPolicy.getRole(namespaceId, roleId);
    if (
      existingRole !== undefined &&
      (existingRole.namespaceId !== namespaceId ||
        existingRole.permissions.length !== 1 ||
        existingRole.permissions[0]?.action !== "operate" ||
        existingRole.permissions[0]?.resourceKind !== resourceKind)
    ) {
      throw new ResourceConflictError(
        `The provisioning Role does not have the exact Namespace and credential source permission.`,
      );
    }
    if (existingRole === undefined) {
      await iamPolicyOperation(() =>
        driver.createNamespaceRole!(
          { policy: state.iamPolicy },
          {
            id: roleId,
            namespaceId,
            name: `Agent credential source operate`,
            permissions: [{ action: "operate", resourceKind }],
          },
        ),
      );
    }
    const bindings = await state.iamPolicy.listAccessBindings(namespaceId);
    for (const source of sources) {
      const exists = bindings.some(
        (binding) =>
          binding.subjectKind === "identity" &&
          binding.subjectId === agent.servicePrincipalId &&
          binding.roleId === roleId &&
          binding.resourceKind === resourceKind &&
          binding.resourceId === source.id,
      );
      if (exists) {
        continue;
      }
      created.push(
        await iamPolicyOperation(() =>
          driver.createNamespaceAccessBinding!(
            { policy: state.iamPolicy },
            {
              id: `binding_${agent.id}_${source.id}_operate`,
              namespaceId,
              subjectKind: "identity",
              subjectId: agent.servicePrincipalId,
              roleId,
              resourceKind,
              resourceId: source.id,
            },
          ),
        ),
      );
    }
    return created;
  }

  /** Ensure exact Source-use grants for every submitted Plugin selection. */
  async function grantSelectedPluginSources(
    state: PlatformUnitOfWork,
    principalId: string,
    agent: Readonly<Agent>,
    selected: readonly string[],
  ): Promise<void> {
    if (iamPolicy.occBindingDriver("createNamespaceAccessBinding") === undefined) {
      return;
    }
    const created = await ensureAgentOperateGrants(
      state,
      agent.namespaceId,
      agent,
      selected.map((id) => ({ kind: "credential_source", namespaceId: agent.namespaceId, id })),
    );
    for (const binding of created) {
      await state.audit.append({
        id: `aud_${crypto.randomUUID()}`,
        installationId,
        namespaceId: agent.namespaceId,
        occurredAt: timestamp(),
        kind: "mutation",
        actorId: principalId,
        source: "occ",
        action: "openclaw.iam.access_bindings.create",
        resource: {
          kind: "credential_source",
          id: binding.resourceId!,
          namespaceId: agent.namespaceId,
        },
        outcome: "success",
        details: {
          bindingId: binding.id,
          subjectKind: binding.subjectKind,
          subjectId: binding.subjectId,
          roleId: binding.roleId,
          reason: "agent_plugin_selection",
          agentId: agent.id,
        },
      });
    }
  }

  /**
   * A caller allowed to deploy the Agent gives its ServicePrincipal the exact operate grant it
   * lacks on each referenced Secret and credential source that the caller can operate, in the
   * deploy unit (RFC-0026). A source the caller cannot operate gets no grant; the Agent principal
   * checks that follow then refuse the deploy.
   */
  async function grantDeployedAgentSources(
    state: PlatformUnitOfWork,
    principalId: string,
    agent: Readonly<Agent>,
    secretBindings: SecretBindings,
    pluginBindings: readonly SelectedPluginBinding[] = [],
  ): Promise<void> {
    if (iamPolicy.occBindingDriver("createNamespaceAccessBinding") === undefined) {
      return;
    }
    const missing: CredentialSourceReference[] = [];
    for (const source of agentOperateSources(agent, secretBindings, pluginBindings)) {
      const caller = (await authority.authorizationDecision(principalId, "operate", source))
        .decision;
      if (!caller.allowed) {
        continue;
      }
      const current = await authority.authorizationDecision(
        agent.servicePrincipalId,
        "operate",
        source,
      );
      if (!current.decision.allowed) {
        missing.push(source);
      }
    }
    for (const binding of await ensureAgentOperateGrants(
      state,
      agent.namespaceId,
      agent,
      missing,
    )) {
      await auditAgentOperateGrant(state, principalId, agent, binding);
    }
  }

  async function auditAgentOperateGrant(
    state: PlatformUnitOfWork,
    principalId: string,
    agent: Readonly<Agent>,
    binding: Readonly<AccessBinding>,
  ): Promise<void> {
    await state.audit.append({
      id: `aud_${crypto.randomUUID()}`,
      installationId,
      namespaceId: agent.namespaceId,
      occurredAt: timestamp(),
      kind: "mutation",
      actorId: principalId,
      source: "occ",
      action: "openclaw.iam.access_bindings.create",
      resource: {
        kind: "credential_source",
        id: binding.resourceId as string,
        namespaceId: agent.namespaceId,
      },
      outcome: "success",
      details: {
        bindingId: binding.id,
        subjectKind: binding.subjectKind,
        subjectId: binding.subjectId,
        roleId: binding.roleId,
        reason: "agent_deploy",
        agentId: agent.id,
      },
    });
  }

  return {
    authorizeBoundCredentialSources,
    authorizeAgentCredentialSources,
    networkPolicySources,
    selectedModelProvider,
    authorizePluginCredentialSources,
    qualifyPluginCredentialSource,
    directTemplateCapable,
    savedStagedPluginIds,
    admitCredentialSources,
    ensureAgentOperateGrants,
    grantSelectedPluginSources,
    auditAgentOperateGrant,
    grantDeployedAgentSources,
  };
}

export type AgentCredentialAccess = ReturnType<typeof createAgentCredentialAccess>;
