import type {
  ChannelDirectoryLookupInput,
  ChannelDirectoryResult,
  ChannelDriver,
  ComputeDriver,
  ConfigurationContext,
  CredentialSourceReference,
  DiscoverAgentModelsBody,
  DriverConfigurationDescriptor,
  SandboxFacet,
  StaticCredentialSource,
  TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { isModelProviderModelId, validateConfiguration } from "@openclaw-enterprise/contracts";
import {
  asRecord,
  hasControlCharacter,
  immutableCopy,
  isNonEmptyString,
} from "@openclaw-enterprise/utils";
import type { DriverConfigurationRegistry } from "./configuration-registry.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import type { DriverRegistry } from "./driver-registry.ts";
import {
  AgentDeletingError,
  ChannelDirectoryError,
  ModelDiscoveryError,
  NotImplementedError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import { exactNamespace } from "./resource-scope.ts";
import { driverOperation } from "./driver-operation.ts";
import type { AgentCredentialAccess } from "./agent-credential-access.ts";
import { credentialSourceRef } from "./credential-source-metadata.ts";
import { CHANNEL_SOURCE_RESOLUTION_TIMEOUT_MS } from "./channel-secret-bindings.ts";

export interface DiscoveredModel {
  readonly id: string;
  readonly name: string;
  readonly contextWindow?: number;
}

/** The controller's HTTP client receives the key only after OCC authorizes the request. */
export type ModelCatalogReader = (
  input:
    | Extract<DiscoverAgentModelsBody, { apiKey: string }>
    | { readonly baseUrl: string; readonly apiKey: string },
) => Promise<readonly DiscoveredModel[]>;

export interface LookupChannelDirectoryInput {
  readonly sourceId: string;
  /** The channel provider whose installed Channel Driver serves this lookup. */
  readonly provider: string;
  readonly context?: ChannelDirectoryLookupInput["context"];
  readonly kind: ChannelDirectoryLookupInput["kind"];
  readonly query?: string;
  readonly cursor?: string;
  readonly ids?: readonly string[];
  readonly agentId?: string;
  readonly configurationId?: string;
}

interface SetupDiscoveryDependencies {
  readonly installationId: string;
  readonly transactions: Pick<ControllerTransactions, "read">;
  readonly authority: Pick<ControllerAuthority, "authorize" | "authorizationDecision">;
  readonly configurations: Pick<DriverConfigurationRegistry, "list">;
  readonly drivers: Pick<DriverRegistry, "configurationDriverSelected">;
  readonly getAgentSandboxPolicy: (
    principalId: string,
    namespaceId: string,
    agentId: string,
    facet: SandboxFacet,
  ) => Promise<{ readonly configuration: DriverConfigurationDescriptor | undefined }>;
  readonly selectedModelProvider: AgentCredentialAccess["selectedModelProvider"];
  readonly ownedTokenServiceDriver: (instanceId: string) => TokenServiceDriver;
  readonly channelDriver: (provider: string) => ChannelDriver | undefined;
  readonly requireGatewaySourceDelivery: (instanceId: string) => {
    owner: TokenServiceDriver;
    compute: ComputeDriver;
  };
}

function validateChannelDirectoryInput(
  input: LookupChannelDirectoryInput,
): readonly string[] | undefined {
  const ids = input.ids;
  // Lengths count code points, as the API contract's JSON Schema maxLength does.
  const characters = (value: string): number => Array.from(value).length;
  const bounded = (value: unknown, max: number, allowEmpty = false): value is string =>
    typeof value === "string" &&
    (allowEmpty || value.length > 0) &&
    characters(value) <= max &&
    !value.includes("\u0000");
  if (
    !bounded(input.sourceId, 200) ||
    !bounded(input.provider, 64) ||
    !/^[a-z][a-z0-9_-]*$/.test(input.provider) ||
    (input.context !== undefined &&
      (!asRecord(input.context) ||
        Object.keys(input.context).length > 8 ||
        Object.entries(input.context).some(
          ([key, value]) =>
            !/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key) ||
            !bounded(value, 200) ||
            hasControlCharacter(value),
        ))) ||
    (input.kind !== "users" && input.kind !== "channels") ||
    (input.query !== undefined && !bounded(input.query, 200, true)) ||
    (input.cursor !== undefined && !bounded(input.cursor, 2048)) ||
    (ids !== undefined &&
      (!Array.isArray(ids) ||
        ids.length === 0 ||
        ids.length > 20 ||
        ids.some(
          (id) =>
            typeof id !== "string" ||
            id.length === 0 ||
            characters(id) > 200 ||
            hasControlCharacter(id),
        ) ||
        new Set(ids).size !== ids.length ||
        input.query !== undefined ||
        input.cursor !== undefined)) ||
    (input.agentId !== undefined && !bounded(input.agentId, 200)) ||
    (input.configurationId !== undefined && !bounded(input.configurationId, 200)) ||
    (input.agentId !== undefined && input.configurationId !== undefined)
  ) {
    throw new ScopeViolationError("The channel directory lookup input is invalid.");
  }
  return ids;
}

function validChannelDirectoryResult(value: unknown): value is ChannelDirectoryResult {
  const result = asRecord(value);
  const bounded = (candidate: unknown, maxLength: number): candidate is string =>
    typeof candidate === "string" &&
    candidate.length > 0 &&
    candidate.length <= maxLength &&
    !hasControlCharacter(candidate);
  if (
    result === undefined ||
    !bounded(result.workspaceId, 200) ||
    (result.workspaceName !== undefined && !bounded(result.workspaceName, 200)) ||
    !Array.isArray(result.candidates) ||
    result.candidates.length > 100 ||
    (result.nextCursor !== undefined && !bounded(result.nextCursor, 2048)) ||
    typeof result.complete !== "boolean"
  ) {
    return false;
  }
  const ids = new Set<string>();
  for (const candidate of result.candidates) {
    const entry = asRecord(candidate);
    if (
      entry === undefined ||
      !bounded(entry.id, 200) ||
      !bounded(entry.name, 200) ||
      (entry.displayName !== undefined && !bounded(entry.displayName, 200)) ||
      ids.has(entry.id)
    ) {
      return false;
    }
    ids.add(entry.id);
  }
  return true;
}

function safeChannelDirectoryResult(
  result: unknown,
  ids: readonly string[] | undefined,
  token: string,
): { value: ChannelDirectoryResult } | { error: ChannelDirectoryError } {
  if (
    !validChannelDirectoryResult(result) ||
    (ids !== undefined &&
      (!result.complete ||
        result.nextCursor !== undefined ||
        result.candidates.some((candidate) => !ids.includes(candidate.id))))
  ) {
    return { error: new ChannelDirectoryError("invalid_response") };
  }
  const safeResult = {
    workspaceId: result.workspaceId,
    ...(result.workspaceName === undefined ? {} : { workspaceName: result.workspaceName }),
    candidates: result.candidates.map((candidate) => ({
      id: candidate.id,
      name: candidate.name,
      ...(candidate.displayName === undefined ? {} : { displayName: candidate.displayName }),
    })),
    ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
    complete: result.complete,
  };
  if (JSON.stringify(safeResult).includes(JSON.stringify(token).slice(1, -1))) {
    return { error: new ChannelDirectoryError("invalid_response") };
  }
  return { value: immutableCopy(safeResult) };
}

/** HTTPS OpenAI-compatible base URL. The path may be a host root or a prefix such as `/v1`. */
export function acceptedDiscoveryBaseUrl(value: string): string | undefined {
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    return undefined;
  }
  const path = endpoint.pathname.replace(/\/$/u, "");
  if (
    endpoint.protocol !== "https:" ||
    endpoint.hostname.length === 0 ||
    endpoint.hostname.includes("*") ||
    endpoint.username !== "" ||
    endpoint.password !== "" ||
    endpoint.port === "0" ||
    endpoint.search !== "" ||
    endpoint.hash !== "" ||
    path.endsWith("/") ||
    path.includes("*")
  ) {
    return undefined;
  }
  return endpoint.origin + path;
}

export class SetupDiscovery {
  private readonly dependencies: SetupDiscoveryDependencies;

  constructor(dependencies: SetupDiscoveryDependencies) {
    this.dependencies = dependencies;
  }

  async discoverAgentModels(
    principalId: string,
    namespaceId: string,
    input: DiscoverAgentModelsBody,
    readModels: ModelCatalogReader,
  ) {
    const { authority, transactions, ownedTokenServiceDriver } = this.dependencies;
    const authorize = async () => {
      await authority.authorize(principalId, "create", {
        kind: "agent",
        id: namespaceId,
        namespaceId,
      });
      if ("sourceId" in input) {
        await authority.authorize(principalId, "operate", {
          kind: "credential_source",
          id: input.sourceId,
          namespaceId,
        });
      }
    };
    await authorize();
    if ("apiKey" in input) {
      await transactions.read((state) => exactNamespace(state, namespaceId));
      const { provider, authMethod, apiKey, baseUrl } = input;
      if (baseUrl !== undefined) {
        // A stored Source secret is never sent to a caller-chosen URL. The caller
        // supplies the key they already hold, and only an OpenAI API key may name the URL.
        if (provider !== "openai" || authMethod !== "api_key") {
          throw new ModelDiscoveryError("invalid_request");
        }
        const endpoint = acceptedDiscoveryBaseUrl(baseUrl);
        if (endpoint === undefined) {
          throw new ModelDiscoveryError("invalid_request");
        }
        return readModels({ provider, authMethod, apiKey, baseUrl: endpoint });
      }
      return readModels({ provider, authMethod, apiKey });
    }

    // The admin opts this provider into discovery. Its inference route must still be
    // approved, but the control plane GET is not an Agent injection permission.
    const target = () =>
      transactions.read(async (state) => {
        await exactNamespace(state, namespaceId);
        const source = await state.credentialSources.findCredentialSource(
          namespaceId,
          input.sourceId,
        );
        if (source?.state !== "ready") {
          throw new ResourceStateConflictError("Select a ready Credential Source.");
        }
        const selection = await this.dependencies.selectedModelProvider(
          state,
          input.modelProviderId,
          source,
        );
        const provider = selection?.provider;
        if (!provider?.discovery) {
          throw new ResourceStateConflictError("Discovery is unavailable for this Model Provider.");
        }
        return { provider, source, owner: ownedTokenServiceDriver(source.tokenServiceInstanceId) };
      });
    const first = await target();
    const { credential } = await driverOperation(
      () =>
        first.owner.resolveCredential(
          {
            sourceRef: credentialSourceRef(first.source),
            tokenServiceInstanceId: first.source.tokenServiceInstanceId,
          },
          AbortSignal.timeout(10_000),
        ),
      "TokenService",
    );
    // HTTP strips surrounding whitespace. Never send a different bearer than the
    // one we check for echoes in the returned model IDs and names.
    if (!isNonEmptyString(credential) || credential.trim() !== credential) {
      throw new ModelDiscoveryError("credentials_rejected");
    }
    // TokenService I/O can outlive a permission grant or a change to the saved route.
    await authorize();
    const { provider, source, owner } = await target();
    if (
      owner !== first.owner ||
      source.tokenServiceInstanceId !== first.source.tokenServiceInstanceId ||
      provider.baseUrl !== first.provider.baseUrl
    ) {
      throw new ResourceStateConflictError("The discovery target changed. Refresh and retry.");
    }
    const rows = await readModels({ baseUrl: provider.baseUrl, apiKey: credential });
    const catalog = new Map(provider.models.map((model) => [model.id, model]));
    const choices = [];
    for (const model of rows) {
      const { id, name } = model;
      if (!isModelProviderModelId(id) || id.includes(credential) || name.includes(credential)) {
        throw new ModelDiscoveryError("invalid_response");
      }
      const configured = catalog.get(id);
      if (provider.discovery === "all" || configured) {
        choices.push({ ...model, name: configured?.name ?? name });
      }
    }
    return choices;
  }

  async lookupChannelDirectory(
    principalId: string,
    namespaceId: string,
    input: LookupChannelDirectoryInput,
    signal?: AbortSignal,
  ): Promise<ChannelDirectoryResult> {
    const ids = validateChannelDirectoryInput(input);
    const first = await this.channelDirectorySource(principalId, namespaceId, input);
    const driver = this.dependencies.channelDriver(input.provider);
    if (driver === undefined) {
      throw new NotImplementedError(
        "channel_directory.lookup",
        "Channel directory lookup is unavailable for this provider.",
      );
    }
    // The provider's Driver declares its lookup fields; refuse others before resolving the Source.
    const context = validateConfiguration(driver.directoryContextSchema(), input.context ?? {});
    if (!context.success) {
      throw new ChannelDirectoryError(
        "invalid_request",
        context.error.details.map(({ path, code }) => ({ path: `/context${path}`, code })),
      );
    }
    // Source metadata lookup is asynchronous. Repeat exact authority immediately before custody.
    await this.authorizeChannelDirectoryUse(principalId, namespaceId, input);
    let token: string;
    try {
      const timeout = AbortSignal.timeout(CHANNEL_SOURCE_RESOLUTION_TIMEOUT_MS);
      const resolved = await driverOperation(
        () =>
          first.owner.resolveCredential(
            { sourceRef: first.ref, tokenServiceInstanceId: first.source.tokenServiceInstanceId },
            signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
          ),
        "TokenService",
      );
      if (!isNonEmptyString(resolved.credential) || !isNonEmptyString(resolved.version)) {
        throw new ChannelDirectoryError("invalid_response");
      }
      token = resolved.credential;
    } catch {
      throw new ChannelDirectoryError("unavailable");
    }
    // Recheck both target and Source authority, readiness, selected owner, and delivery
    // qualification after owner I/O before the Channel Driver can contact its provider.
    const current = await this.channelDirectorySource(principalId, namespaceId, input);
    if (
      current.source.tokenServiceInstanceId !== first.source.tokenServiceInstanceId ||
      current.owner !== first.owner ||
      current.compute !== first.compute
    ) {
      throw new ResourceStateConflictError(
        "The channel directory credential changed. Refresh and retry.",
      );
    }
    await this.authorizeChannelDirectoryUse(principalId, namespaceId, input);
    let result: ChannelDirectoryResult;
    try {
      result = await driver.lookupDirectory(
        {
          token,
          ...(input.context === undefined ? {} : { context: input.context }),
          kind: input.kind,
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
          ...(ids === undefined ? {} : { ids }),
        },
        signal,
      );
    } catch (error) {
      if (!(error instanceof ChannelDirectoryError)) {
        throw new ChannelDirectoryError("unavailable");
      }
      // Keep only the field path and code a Driver names; never its messages.
      const details = error.details?.slice(0, 32).map(({ path, code }) => ({ path, code }));
      throw new ChannelDirectoryError(error.reason, details);
    }
    const outcome = safeChannelDirectoryResult(result, ids, token);
    if ("error" in outcome) {
      throw outcome.error;
    }
    return outcome.value;
  }

  private async authorizeChannelDirectoryUse(
    principalId: string,
    namespaceId: string,
    input: LookupChannelDirectoryInput,
  ): Promise<void> {
    if (input.agentId !== undefined) {
      await this.dependencies.authority.authorize(principalId, "update", {
        kind: "agent",
        id: input.agentId,
        namespaceId,
      });
    } else if (input.configurationId !== undefined) {
      await this.dependencies.authority.authorize(principalId, "update", {
        kind: "configuration",
        id: input.configurationId,
        namespaceId,
      });
    } else {
      await this.dependencies.authority.authorize(principalId, "create", {
        kind: "agent",
        id: namespaceId,
        namespaceId,
      });
    }
    await this.dependencies.authority.authorize(principalId, "operate", {
      kind: "credential_source",
      id: input.sourceId,
      namespaceId,
    });
  }

  private async channelDirectorySource(
    principalId: string,
    namespaceId: string,
    input: LookupChannelDirectoryInput,
  ): Promise<{
    readonly ref: CredentialSourceReference;
    readonly source: Readonly<StaticCredentialSource>;
    readonly owner: TokenServiceDriver;
    readonly compute: ComputeDriver;
  }> {
    await this.authorizeChannelDirectoryUse(principalId, namespaceId, input);
    return this.dependencies.transactions.read(async (state) => {
      const namespace = await exactNamespace(state, namespaceId);
      if (input.agentId !== undefined) {
        const agent = await state.agents.findAgent(namespace.id, input.agentId);
        if (agent === undefined) {
          throw new ScopeViolationError("The Agent does not belong to the exact Namespace.");
        }
        if (agent.status !== "active") {
          throw new AgentDeletingError();
        }
      } else if (input.configurationId !== undefined) {
        const configuration = await state.configurations.findConfiguration(
          namespace.id,
          input.configurationId,
        );
        if (configuration?.kind !== "agent") {
          throw new ScopeViolationError(
            "The Configuration does not belong to the exact Namespace.",
          );
        }
      }
      const source = await state.credentialSources.findCredentialSource(
        namespace.id,
        input.sourceId,
      );
      if (source === undefined) {
        throw new ScopeViolationError(
          "The Credential Source does not belong to the exact Namespace.",
        );
      }
      if (source.type !== "static" || source.state !== "ready") {
        throw new ResourceStateConflictError(
          "Channel directory lookup requires a ready static TokenService Credential Source.",
        );
      }
      const { owner, compute } = this.dependencies.requireGatewaySourceDelivery(
        source.tokenServiceInstanceId,
      );
      return {
        ref: { kind: "credential_source", namespaceId: namespace.id, id: source.id },
        source,
        owner,
        compute,
      };
    });
  }

  async discoverConfigurations(
    principalId: string,
    context: ConfigurationContext,
  ): Promise<readonly DriverConfigurationDescriptor[]> {
    if (context.scope === "installation") {
      await this.dependencies.authority.authorize(principalId, "administer", {
        kind: "installation",
        id: this.dependencies.installationId,
      });
      return this.dependencies.configurations
        .list("installation")
        .filter((entry) =>
          this.dependencies.drivers.configurationDriverSelected(entry.capability, entry.driverId),
        )
        .map((entry) => ({
          capability: entry.capability,
          driverId: entry.driverId,
          ...(entry.configuredDriverId === undefined
            ? {}
            : { configuredDriverId: entry.configuredDriverId }),
          implementation: entry.implementation,
          scope: entry.contribution.scope,
          key: entry.contribution.key,
          configurationSchema: entry.contribution.configurationSchema,
          ...(entry.startupConfiguration === undefined
            ? {}
            : { startupConfiguration: entry.startupConfiguration }),
          binding: entry.binding,
          actions: {},
        }));
    }
    if (context.scope !== "agent") {
      throw new ScopeViolationError("Unsupported configuration scope.");
    }
    const { namespaceId, agentId } = context;
    await this.dependencies.authority.authorize(principalId, "read", {
      kind: "agent",
      id: agentId,
      namespaceId,
    });
    await this.dependencies.transactions.read(async (state) => {
      await exactNamespace(state, namespaceId);
      if ((await state.agents.findAgent(namespaceId, agentId)) === undefined) {
        throw new ScopeViolationError("The Agent is unavailable in this Namespace.");
      }
    });
    const configurations: DriverConfigurationDescriptor[] = [];
    for (const entry of this.dependencies.configurations.list("agent")) {
      if (
        !this.dependencies.drivers.configurationDriverSelected(entry.capability, entry.driverId)
      ) {
        continue;
      }
      if (entry.binding === "sandbox-policy") {
        const decision = await this.dependencies.authority.authorizationDecision(
          principalId,
          "read",
          {
            kind: "sandbox_policy",
            id: `sbp_${agentId.slice(4)}`,
            namespaceId,
          },
        );
        if (!decision.decision.allowed) {
          continue;
        }
        const view = await this.dependencies.getAgentSandboxPolicy(
          principalId,
          namespaceId,
          agentId,
          "networking",
        );
        if (view.configuration !== undefined) {
          configurations.push(view.configuration);
        }
      }
    }
    return configurations;
  }
}
