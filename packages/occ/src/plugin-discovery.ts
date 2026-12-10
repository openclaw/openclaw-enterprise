import { namespacePluginDriver } from "./driver-registry.ts";
import { pluginOwner } from "./agent-plugin-validation.ts";
import type { DedicatedModelDelivery } from "./agent-credential-delivery.ts";
import type { AgentCredentialAccess } from "./agent-credential-access.ts";
import { driverOperation } from "./driver-operation.ts";
import { isDeepStrictEqual } from "node:util";
import {
  isTextOnlyPluginRelease,
  importedPluginDigest,
  pathCovered,
  type Agent,
  type AgentPluginCredentialSlot,
  type Configuration,
  type ConnectionTemplateVersion,
  type CredentialSource,
  type StoredCredentialSource,
  type CredentialSourceReference,
  type HarnessExecutionMode,
  type PluginDiscoveryDecision,
  type McpDiscoveryConnection,
  type Namespace,
  type PluginCatalogEntry,
  type PluginCatalogPage,
  type PluginConnectionRelease,
  type PluginDesiredState,
  type PluginDiscoveryAuthentication,
  type PluginDriver,
  type RevisionHarnessDescriptor,
  type SavedAgentPluginCredentialSlot,
  type TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import { resolveConfiguredHarnessId, type ModelPolicyAgent } from "./configured-harness.ts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import {
  AgentDeletingError,
  ConfigurationHarnessError,
  DependencyUnavailableError,
  NamespaceNotReadyError,
  NotImplementedError,
  PluginDiscoveryError,
  PluginPolicyValidationError,
  ResourceStateConflictError,
  ScopeViolationError,
  SecretBindingValidationError,
} from "./errors.ts";
import { harnessAuthBinding } from "./harness-auth.ts";
import type { ConfigurationOwnership } from "./ports/configurations.ts";
import type { PluginReleaseSummary } from "./ports/plugin-releases.ts";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import { exactAgent, exactNamespace } from "./resource-scope.ts";

type PluginDiscoveryCredential = {
  readonly credentialSource?: CredentialSourceReference;
};

export type PluginCatalogInput = PluginDiscoveryCredential & {
  readonly catalog?: "namespace";
  readonly cursor?: string;
  readonly q?: string;
};

export type PluginDetailsInput = PluginDiscoveryCredential & {
  readonly pluginId: string;
  readonly managedConnection?: McpDiscoveryConnection;
};

type DiscoveryContext = { readonly agentId: string } | { readonly harnessId: string };

export type McpToolReader = (
  endpoint: string,
  accessToken: string | null,
  signal?: AbortSignal,
  options?: {
    readonly allowedMethods: readonly ("POST" | "GET" | "DELETE")[];
    readonly beforeRequest: () => Promise<void>;
  },
) => Promise<ReadonlySet<string>>;

type PluginHarness = Pick<RevisionHarnessDescriptor, "id" | "mode">;

type PluginTarget = {
  state: PlatformReadView;
  namespace: Readonly<Namespace>;
  driver: PluginDriver;
  harness: PluginHarness;
};

type SavedPluginTarget = PluginTarget & {
  agent: Readonly<Agent>;
  modelSource?: CredentialSource;
};

interface PluginDiscoveryDependencies {
  readonly dedicatedModelDelivery: () => DedicatedModelDelivery | undefined;
  readonly transactions: Pick<ControllerTransactions, "read">;
  readonly authority: Pick<ControllerAuthority, "authorize" | "authorizationDecision" | "canRead">;
  readonly ownedTokenServiceDriver: (instanceId: string) => TokenServiceDriver;
  readonly qualifyPluginCredentialSource: AgentCredentialAccess["qualifyPluginCredentialSource"];
  readonly readConfiguration: (
    metadata: ConfigurationOwnership,
  ) => Promise<Readonly<Configuration>>;
  readonly modelPolicyAgent: (executionMode: HarnessExecutionMode) => ModelPolicyAgent;
  readonly pluginDriver: (harnessId: string) => PluginDriver;
  readonly enabledPluginDrivers: () => readonly PluginDriver[];
  readonly validatePluginPlacement: (
    driver: PluginDriver,
    plugins: PluginDesiredState,
    harness: Readonly<PluginHarness>,
    stagedPluginIds?: ReadonlySet<string>,
  ) => void;
}

function selectableWithoutTools(
  release: PluginReleaseSummary,
  decision: PluginDiscoveryDecision | undefined,
) {
  return !decision?.requiresToolsForMcpOnly || release.hasSkills;
}

function importedCatalogEntry(
  release: PluginReleaseSummary,
  decision: PluginDiscoveryDecision | undefined,
): PluginCatalogEntry {
  return {
    id: `occ-import:${release.digest}`,
    ...(release.mcpServers.length === 0 && { policyScope: "enablement_only" as const }),
    name: [release.name, release.version, `(${release.digest.slice(0, 12)})`]
      .filter(Boolean)
      .join(" "),
    ...(release.description === undefined ? {} : { description: release.description }),
    selectableWithoutTools: selectableWithoutTools(release, decision),
    tools: [],
  };
}

function importedCatalogEntries(
  releases: readonly PluginReleaseSummary[],
  decision: PluginDiscoveryDecision | undefined,
  q?: string,
) {
  const query = q?.toLowerCase() ?? "";
  return releases
    .map((release) => importedCatalogEntry(release, decision))
    .filter(({ id, name, description }) =>
      [id, name, description ?? ""].some((value) => value.toLowerCase().includes(query)),
    );
}

const PLUGIN_ID_SHAPE = /^[A-Za-z0-9._~:@-]{1,253}$/u;

/** Drivers without a check retain their native catalog and credential contract. */
export function checkPluginDiscovery(
  driver: PluginDriver,
  harness: PluginHarness,
  source?: CredentialSource,
  delivery?: DedicatedModelDelivery,
): PluginDiscoveryDecision | undefined {
  const decision = driver.checkDiscovery
    ? driver.checkDiscovery({ harnessId: harness.id, source, delivery })
    : driver.harnessId === harness.id
      ? {
          catalog: "default" as const,
          ...(driver.discoveryCredential !== "none" &&
            !source && { unavailableReason: "credential_required" as const }),
        }
      : undefined;
  if (
    decision &&
    (harness.mode !== "dedicated" ||
      (decision.catalog !== "namespace" && (!driver.discoverCatalog || !driver.getCatalogPlugin)))
  ) {
    return { ...decision, unavailableReason: "unsupported" };
  }
  return decision;
}

/**
 * Discovery's refusal for a plugin ID the selected Driver does not offer. It names the IDs only
 * in the selection-key shape, and the offered ID only as the versioned form of the rejected one.
 * The request body has no `/plugins` member, so the refusal has no request path.
 */
function undiscoveredPlugin(
  driverId: string,
  error: PluginPolicyValidationError,
): PluginPolicyValidationError {
  const pluginId =
    error.pluginId !== undefined && PLUGIN_ID_SHAPE.test(error.pluginId)
      ? error.pluginId
      : undefined;
  const offeredId =
    pluginId !== undefined &&
    error.offeredId !== undefined &&
    PLUGIN_ID_SHAPE.test(error.offeredId) &&
    error.offeredId.startsWith(`${pluginId}@`)
      ? error.offeredId
      : undefined;
  return new PluginPolicyValidationError(
    "unknownPlugin",
    driverId,
    pluginId,
    offeredId,
  ).withoutRequestPath();
}

function assertDiscoveryResponse(value: unknown, token?: string): void {
  const serialized = JSON.stringify(value);
  if (
    serialized === undefined ||
    (token !== undefined &&
      (token.length === 0 || serialized.includes(JSON.stringify(token).slice(1, -1))))
  ) {
    throw new PluginDiscoveryError("invalid_response");
  }
}

async function invokePluginDiscovery<T>(
  driver: PluginDriver,
  discover: (authentication: PluginDiscoveryAuthentication) => Promise<T>,
  authentication: PluginDiscoveryAuthentication,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  try {
    const value = await discover(authentication);
    assertDiscoveryResponse(value, authentication.accessToken);
    return value;
  } catch (error) {
    // Rebuild Plugin refusals without Driver-supplied text or credential material.
    if (error instanceof PluginPolicyValidationError && error.pluginId !== undefined) {
      throw undiscoveredPlugin(driver.id, error);
    }
    throw new PluginDiscoveryError(
      error instanceof PluginDiscoveryError ? error.reason : "unavailable",
    );
  }
}

export function createPluginDiscovery(dependencies: PluginDiscoveryDependencies) {
  const { read } = dependencies.transactions;
  const { authorize, authorizationDecision, canRead } = dependencies.authority;

  function namespaceImportDriver(harness: PluginHarness) {
    const driver =
      harness.mode === "dedicated"
        ? namespacePluginDriver(dependencies.enabledPluginDrivers(), harness.id)
        : undefined;
    if (!driver) {
      throw new NotImplementedError(
        "agent_plugins.driver",
        "No enabled catalog offers Namespace plugins for this Harness.",
      );
    }
    return driver;
  }

  // An explicit Namespace request never consults the native catalog or resolves model credentials.
  async function withImportTarget<T>(
    principalId: string,
    namespaceId: string,
    context: DiscoveryContext,
    use: (target: PluginTarget) => Promise<T>,
  ): Promise<T> {
    if ("agentId" in context) {
      return withSavedPluginTarget(principalId, namespaceId, context.agentId, use, "namespace");
    }
    await authorize(principalId, "create", { kind: "agent", id: namespaceId, namespaceId });
    return read(async (state) =>
      use({
        state,
        namespace: await exactNamespace(state, namespaceId),
        driver: namespaceImportDriver({ id: context.harnessId, mode: "dedicated" }),
        harness: { id: context.harnessId, mode: "dedicated" },
      }),
    );
  }

  function discoverNamespacePlugins(
    principalId: string,
    namespaceId: string,
    context: DiscoveryContext,
    input: PluginCatalogInput,
  ): Promise<PluginCatalogPage> {
    return withImportTarget(
      principalId,
      namespaceId,
      context,
      async ({ state, driver, harness }) => {
        if (input.credentialSource !== undefined || input.cursor !== undefined) {
          throw new ConfigurationHarnessError(
            "The separate Namespace plugin catalog does not accept credentials or pagination cursors.",
          );
        }
        await authorize(principalId, "read", { kind: "namespace", id: namespaceId, namespaceId });
        const decision = checkPluginDiscovery(driver, harness);
        const releases = await state.pluginReleases.list(namespaceId, {
          textSkillsOnly: decision?.textSkillsOnly === true,
        });
        const plugins = importedCatalogEntries(releases, decision, input.q);
        if (plugins.length) {
          dependencies.validatePluginPlacement(
            driver,
            Object.fromEntries(plugins.map(({ id }) => [id, { enabled: true }])),
            harness,
          );
        }
        const credentialSlots = await readableCredentialSlots(
          state,
          principalId,
          namespaceId,
          driver,
          releases,
        );
        return { plugins, nextCursor: null, credentialSlots };
      },
    );
  }

  async function discoverNamespacePluginDetails(
    principalId: string,
    namespaceId: string,
    context: DiscoveryContext,
    input: PluginDetailsInput,
    signal?: AbortSignal,
    readMcpTools?: McpToolReader,
  ): Promise<PluginCatalogEntry> {
    if (input.managedConnection) {
      if (!readMcpTools || input.credentialSource) {
        throw new NotImplementedError("agent_plugins.discovery", "MCP discovery is unavailable.");
      }
      return discoverMcpTools(
        principalId,
        namespaceId,
        context,
        input.pluginId,
        input.managedConnection,
        readMcpTools,
        signal,
      );
    }
    const { pluginId } = input;
    return withImportTarget(
      principalId,
      namespaceId,
      context,
      async ({ state, driver, harness }) => {
        if (input.credentialSource) {
          throw new ConfigurationHarnessError(
            "Imported releases do not accept discovery credentials.",
          );
        }
        const decision = checkPluginDiscovery(driver, harness);
        const release = await discoveryRelease(
          state,
          principalId,
          namespaceId,
          driver,
          pluginId,
          decision?.textSkillsOnly === true,
        );
        dependencies.validatePluginPlacement(driver, { [pluginId]: { enabled: true } }, harness);
        if (!release) {
          throw new PluginPolicyValidationError("unknownPlugin", driver.id, pluginId);
        }
        return importedCatalogEntry(release, decision);
      },
    );
  }

  function prepareCatalog(
    principalId: string,
    namespaceId: string,
    input: PluginCatalogInput,
    signal?: AbortSignal,
  ) {
    return (driver: PluginDriver) => {
      if (!driver.discoverCatalog) {
        throw new NotImplementedError(
          "agent_plugins.discovery",
          "Plugin discovery is unavailable.",
        );
      }
      return async (authentication: PluginDiscoveryAuthentication) => {
        const page = await driver.discoverCatalog!(
          {
            ...authentication,
            ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
            ...(input.q === undefined ? {} : { q: input.q }),
          },
          signal,
        );
        const decision = checkPluginDiscovery(driver, { id: driver.harnessId, mode: "dedicated" });
        if (
          input.cursor ||
          decision?.catalog !== "combined" ||
          !(await canRead(principalId, { kind: "namespace", id: namespaceId, namespaceId }))
        ) {
          return page;
        }
        const releases = await read((state) =>
          state.pluginReleases.list(namespaceId, {
            textSkillsOnly: decision.textSkillsOnly === true,
          }),
        );
        return {
          ...page,
          plugins: [...page.plugins, ...importedCatalogEntries(releases, decision, input.q)],
        };
      };
    };
  }

  function prepareDetails(pluginId: string, signal?: AbortSignal) {
    return (driver: PluginDriver) => {
      if (!driver.getCatalogPlugin) {
        throw new NotImplementedError(
          "agent_plugins.discovery",
          "Plugin tool discovery is unavailable.",
        );
      }
      return (authentication: PluginDiscoveryAuthentication) =>
        driver.getCatalogPlugin!({ ...authentication, pluginId }, signal);
    };
  }

  async function discoverAgentPlugins(
    principalId: string,
    namespaceId: string,
    input: PluginCatalogInput & { readonly harnessId: string },
    signal?: AbortSignal,
  ): Promise<PluginCatalogPage> {
    if (input.catalog === "namespace") {
      return discoverNamespacePlugins(
        principalId,
        namespaceId,
        { harnessId: input.harnessId },
        input,
      );
    }
    const page = await withNamespacePluginCredential(
      principalId,
      namespaceId,
      input,
      signal,
      prepareCatalog(principalId, namespaceId, input, signal),
    );
    return catalogWithSlots(
      principalId,
      namespaceId,
      dependencies.pluginDriver(input.harnessId),
      page,
    );
  }

  async function catalogWithSlots(
    principalId: string,
    namespaceId: string,
    driver: PluginDriver,
    page: PluginCatalogPage,
  ): Promise<PluginCatalogPage> {
    if (!driver.credentials) {
      return page;
    }
    const credentialSlots = await read(async (state) => {
      const namespace = await exactNamespace(state, namespaceId);
      if (namespace.status !== "ready") {
        throw new NamespaceNotReadyError();
      }
      return readableCredentialSlots(state, principalId, namespaceId, driver);
    });
    return { ...page, credentialSlots };
  }

  async function discoverAgentPluginDetails(
    principalId: string,
    namespaceId: string,
    input: PluginDetailsInput & { readonly harnessId: string },
    signal?: AbortSignal,
    readMcpTools?: McpToolReader,
  ): Promise<PluginCatalogEntry> {
    if (input.managedConnection || importedPluginDigest(input.pluginId)) {
      return discoverNamespacePluginDetails(
        principalId,
        namespaceId,
        { harnessId: input.harnessId },
        input,
        signal,
        readMcpTools,
      );
    }
    return withNamespacePluginCredential(
      principalId,
      namespaceId,
      input,
      signal,
      prepareDetails(input.pluginId, signal),
    );
  }

  async function withNamespacePluginCredential<T>(
    principalId: string,
    namespaceId: string,
    input: PluginDiscoveryCredential & { readonly harnessId: string },
    signal: AbortSignal | undefined,
    prepareDiscovery: (
      driver: PluginDriver,
    ) => (authentication: PluginDiscoveryAuthentication) => Promise<T>,
  ): Promise<T> {
    const agentScope = { kind: "agent" as const, id: namespaceId, namespaceId };
    await authorize(principalId, "create", agentScope);
    await read((state) => exactNamespace(state, namespaceId));
    const getDriver = () => {
      const driver = dependencies.pluginDriver(input.harnessId);
      const decision = checkPluginDiscovery(driver, { id: input.harnessId, mode: "dedicated" });
      if (!decision || decision.unavailableReason === "unsupported") {
        throw new NotImplementedError(
          "agent_plugins.discovery",
          "Plugin discovery is unavailable.",
        );
      }
      return driver;
    };
    return withPluginDiscoveryCredential(
      principalId,
      namespaceId,
      input,
      getDriver,
      prepareDiscovery,
      async (driver, source) => {
        // A stored credential's backend read can outlive its grants or the selected catalog.
        await authorize(principalId, "create", agentScope);
        if (source) {
          await authorize(principalId, "operate", source);
        }
        await read((state) => exactNamespace(state, namespaceId));
        if (getDriver() !== driver) {
          throw new ResourceStateConflictError("The plugin catalog changed. Refresh and retry.");
        }
      },
      signal,
    );
  }

  async function withPluginDiscoveryCredential<T>(
    principalId: string,
    namespaceId: string,
    credential: PluginDiscoveryCredential,
    getDriver: () => PluginDriver,
    prepareDiscovery: (
      driver: PluginDriver,
    ) => (authentication: PluginDiscoveryAuthentication) => Promise<T>,
    validateCurrent: (
      driver: PluginDriver,
      source: CredentialSourceReference | undefined,
    ) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<T> {
    const reference = credential.credentialSource;
    if (reference !== undefined) {
      if (reference.namespaceId !== namespaceId || reference.kind !== "credential_source") {
        throw new SecretBindingValidationError(
          "Credential-source references must identify the exact Namespace.",
        );
      }
      await authorize(principalId, "operate", reference);
    }
    const driver = getDriver();
    if (driver.discoveryCredential === "none" && reference !== undefined) {
      throw new ConfigurationHarnessError(
        "The selected catalog does not accept discovery credentials. Remove the credential and try again.",
      );
    }
    const discover = prepareDiscovery(driver);
    if (reference === undefined) {
      await validateCurrent(driver, undefined);
      if (driver.discoveryCredential !== "none") {
        throw new PluginDiscoveryError("credentials_rejected");
      }
      return invokePluginDiscovery(driver, discover, {}, signal);
    }

    const readSource = () =>
      read(async (state) => {
        const namespace = await exactNamespace(state, namespaceId);
        const source = await state.credentialSources.findCredentialSource(
          namespaceId,
          reference.id,
        );
        if (
          namespace.status !== "ready" ||
          source?.state !== "ready" ||
          source.ownerCapability !== "token_service"
        ) {
          throw new ResourceStateConflictError(
            "Choose a ready TokenService account Source for this catalog.",
          );
        }
        return source;
      });
    const source = await readSource();
    const account = driver.discoveryAccount?.(source);
    if (!account) {
      throw new ResourceStateConflictError("Choose a compatible account Source for this catalog.");
    }
    const owner = dependencies.ownedTokenServiceDriver(source.tokenServiceInstanceId);
    const deadline = AbortSignal.timeout(30_000);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const resolved = await driverOperation(
      () =>
        owner.resolveCredential(
          { sourceRef: reference, tokenServiceInstanceId: source.tokenServiceInstanceId },
          requestSignal,
        ),
      "TokenService",
    );
    requestSignal.throwIfAborted();
    await validateCurrent(driver, reference);
    const current = await readSource();
    if (
      current.type !== source.type ||
      current.tokenServiceInstanceId !== source.tokenServiceInstanceId ||
      !isDeepStrictEqual(driver.discoveryAccount?.(current), account) ||
      dependencies.ownedTokenServiceDriver(current.tokenServiceInstanceId) !== owner
    ) {
      throw new ResourceStateConflictError("The account Source changed. Refresh and retry.");
    }
    return invokePluginDiscovery(
      driver,
      discover,
      { accessToken: resolved.credential, ...account },
      signal,
    );
  }

  async function readableCredentialSlots(
    state: PlatformReadView,
    principalId: string,
    namespaceId: string,
    driver: PluginDriver,
    imports?: readonly PluginReleaseSummary[],
  ): Promise<readonly AgentPluginCredentialSlot[]> {
    if (!driver.credentials || (imports && !imports.some(({ mcpServers }) => mcpServers.length))) {
      return [];
    }
    const sources: StoredCredentialSource[] = [];
    const templates = new Map<string, ConnectionTemplateVersion>();
    for (const source of await state.credentialSources.listCredentialSources(namespaceId)) {
      const ref = { kind: "credential_source" as const, namespaceId, id: source.id };
      if (
        source.ownerCapability !== "token_service" ||
        source.state !== "ready" ||
        !source.connectionTemplateId ||
        !(await canRead(principalId, ref))
      ) {
        continue;
      }
      try {
        const template = await dependencies.qualifyPluginCredentialSource(
          state,
          namespaceId,
          source,
        );
        sources.push(source);
        templates.set(source.id, template);
      } catch (error) {
        if (!(
          error instanceof ResourceStateConflictError || error instanceof DependencyUnavailableError
        )) {
          throw error;
        }
      }
    }
    const releases =
      imports ??
      (driver.inspectPackage &&
      (await canRead(principalId, { kind: "namespace", id: namespaceId, namespaceId }))
        ? await state.pluginReleases.list(namespaceId)
        : []);
    const slots = driver.credentials.choices(sources, templates, releases);
    return imports ? slots.filter(({ pluginId }) => importedPluginDigest(pluginId)) : slots;
  }

  async function savedCredentialSlots(
    state: PlatformReadView,
    principalId: string,
    namespaceId: string,
    driver: PluginDriver,
    agent: Readonly<Agent>,
    decision: PluginDiscoveryDecision,
  ): Promise<readonly SavedAgentPluginCredentialSlot[]> {
    const imports =
      decision.catalog === "namespace"
        ? (await canRead(principalId, { kind: "namespace", id: namespaceId, namespaceId }))
          ? await state.pluginReleases.list(namespaceId, {
              textSkillsOnly: decision.textSkillsOnly === true,
            })
          : []
        : undefined;
    const slots = await readableCredentialSlots(state, principalId, namespaceId, driver, imports);
    if (!driver.credentials) {
      return slots;
    }
    const bound = new Map<AgentPluginCredentialSlot, string>();
    for (const [pluginId, selection] of Object.entries(agent.plugins ?? {})) {
      if (!selection.enabled) {
        continue;
      }
      const pluginSlots = slots.filter((slot) => slot.pluginId === pluginId);
      if (pluginSlots.length === 0) {
        continue;
      }
      let release: PluginConnectionRelease | undefined;
      try {
        release = await discoveryRelease(
          state,
          principalId,
          namespaceId,
          driver,
          pluginId,
          decision.textSkillsOnly === true,
        );
      } catch (error) {
        if (error instanceof DependencyUnavailableError) {
          continue;
        }
        throw error;
      }
      for (const slot of pluginSlots) {
        try {
          const sourceId = await verifiedSavedPluginBinding(
            state,
            namespaceId,
            driver,
            agent,
            pluginId,
            slot.id,
            release,
          );
          if (sourceId !== undefined) {
            bound.set(slot, sourceId);
          }
        } catch (error) {
          if (!(error instanceof DependencyUnavailableError)) {
            throw error;
          }
        }
      }
    }
    return slots.map((slot) => {
      const sourceId = bound.get(slot);
      return sourceId === undefined ? slot : { ...slot, boundSourceId: sourceId };
    });
  }

  // Resolve only in the caller's Namespace. The Plugin Driver receives endpoint
  // metadata, never the full archive or executable skill bytes for tool discovery.
  async function discoveryRelease(
    state: PlatformReadView,
    principalId: string,
    namespaceId: string,
    driver: PluginDriver,
    pluginId: string,
    textSkillsOnly: boolean,
  ): Promise<PluginReleaseSummary | undefined> {
    const digest = importedPluginDigest(pluginId);
    if (!digest) {
      return undefined;
    }
    await authorize(principalId, "read", { kind: "namespace", id: namespaceId, namespaceId });
    const release = driver.inspectPackage && (await state.pluginReleases.find(namespaceId, digest));
    if (
      !release ||
      release.digest !== digest ||
      (textSkillsOnly && !isTextOnlyPluginRelease(release))
    ) {
      throw new PluginPolicyValidationError("unknownPlugin", driver.id, pluginId);
    }
    const { name, mcpServers, version, description } = release;
    return {
      name,
      digest,
      mcpServers,
      hasSkills: release.skills.length > 0,
      ...(version !== undefined && { version }),
      ...(description !== undefined && { description }),
    };
  }

  async function verifiedSavedPluginBinding(
    state: PlatformReadView,
    namespaceId: string,
    driver: PluginDriver,
    agent: Readonly<Agent>,
    pluginId: string,
    slot: string,
    release?: PluginConnectionRelease,
  ): Promise<string | undefined> {
    const credentials = driver.credentials;
    const selection = agent.plugins?.[pluginId];
    if (!credentials || !selection?.enabled) {
      return undefined;
    }
    try {
      const selected = credentials.selectedBindings({ pluginId, selection });
      const accountsForSlot = selected[slot];
      const bound = accountsForSlot?.default;
      if (!accountsForSlot || !bound) {
        return undefined;
      }
      const sources = new Map<string, StoredCredentialSource>();
      const templates = new Map<string, ConnectionTemplateVersion>();
      const bindings = release ? [accountsForSlot] : Object.values(selected);
      for (const accounts of bindings) {
        for (const sourceId of Object.values(accounts)) {
          if (sources.has(sourceId)) {
            continue;
          }
          const ref = { kind: "credential_source" as const, namespaceId, id: sourceId };
          if (
            !(await authorizationDecision(agent.servicePrincipalId, "operate", ref)).decision
              .allowed
          ) {
            return undefined;
          }
          const source = await state.credentialSources.findCredentialSource(namespaceId, sourceId);
          if (source?.ownerCapability !== "token_service" || source.state !== "ready") {
            return undefined;
          }
          templates.set(
            sourceId,
            await dependencies.qualifyPluginCredentialSource(state, namespaceId, source),
          );
          sources.set(sourceId, source);
        }
      }
      const modelBinding = harnessAuthBinding(agent.harnessAuth);
      await credentials.validate(
        { [pluginId]: selection },
        [...sources.values()],
        modelBinding?.method === "credential_source" ? modelBinding.sourceId : undefined,
        templates,
        release ? { [pluginId]: release } : undefined,
        release ? slot : undefined,
      );
      return bound;
    } catch (error) {
      if (
        error instanceof ConfigurationHarnessError ||
        error instanceof ResourceStateConflictError ||
        error instanceof PluginPolicyValidationError
      ) {
        return undefined;
      }
      throw error;
    }
  }

  async function getSavedAgentPluginPolicyCapabilities(
    principalId: string,
    namespaceId: string,
    agentId: string,
  ) {
    return withSavedPluginTarget(
      principalId,
      namespaceId,
      agentId,
      async ({ state, agent, driver, harness, modelSource }) => {
        const decision = checkPluginDiscovery(
          driver,
          harness,
          modelSource,
          dependencies.dedicatedModelDelivery(),
        );
        if (!decision) {
          throw new NotImplementedError("agent_plugins.driver", "This catalog is unavailable.");
        }
        const {
          policyCapabilities = driver.policyCapabilities,
          hostedCredential,
          catalog,
          unavailableReason,
        } = decision;
        return immutableCopy({
          ...(hostedCredential === undefined ? {} : { hostedCredential }),
          driver: { id: driver.id, implementation: driver.implementation },
          ...policyCapabilities,
          catalog,
          ...(unavailableReason && { unavailableReason }),
          ...(driver.credentials && agent.executionMode === "dedicated"
            ? {
                credentialSlots: await savedCredentialSlots(
                  state,
                  principalId,
                  namespaceId,
                  driver,
                  agent,
                  decision,
                ),
              }
            : {}),
          discoveryCredential: driver.discoveryCredential ?? "required",
        });
      },
      "capabilities",
    );
  }

  async function discoverSavedAgentPlugins(
    principalId: string,
    namespaceId: string,
    agentId: string,
    input: PluginCatalogInput,
    signal?: AbortSignal,
  ): Promise<PluginCatalogPage> {
    if (input.catalog === "namespace") {
      return discoverNamespacePlugins(principalId, namespaceId, { agentId }, input);
    }
    const {
      value: page,
      driver,
      harness,
    } = await withSavedAgentPluginCredential(
      principalId,
      namespaceId,
      agentId,
      prepareCatalog(principalId, namespaceId, input, signal),
      input.credentialSource,
      signal,
    );
    if (page.plugins.length === 0) {
      return page;
    }
    const result = {
      ...page,
      plugins: page.plugins.filter((entry) => {
        try {
          dependencies.validatePluginPlacement(driver, { [entry.id]: { enabled: true } }, harness);
          return true;
        } catch (error) {
          if (error instanceof ConfigurationHarnessError) {
            return false;
          }
          throw error;
        }
      }),
    };
    return driver.inspectPackage && result.plugins.some(({ id }) => importedPluginDigest(id))
      ? catalogWithSlots(principalId, namespaceId, driver, result)
      : result;
  }

  async function discoverSavedAgentPluginDetails(
    principalId: string,
    namespaceId: string,
    agentId: string,
    input: PluginDetailsInput,
    signal?: AbortSignal,
    readMcpTools?: McpToolReader,
  ): Promise<PluginCatalogEntry> {
    if (input.managedConnection || importedPluginDigest(input.pluginId)) {
      return discoverNamespacePluginDetails(
        principalId,
        namespaceId,
        { agentId },
        input,
        signal,
        readMcpTools,
      );
    }
    const {
      value: entry,
      driver,
      harness,
    } = await withSavedAgentPluginCredential(
      principalId,
      namespaceId,
      agentId,
      prepareDetails(input.pluginId, signal),
      input.credentialSource,
      signal,
    );
    dependencies.validatePluginPlacement(driver, { [entry.id]: { enabled: true } }, harness);
    return entry;
  }

  function selectCatalog(
    harness: PluginHarness,
    catalog: "namespace" | "capabilities" | undefined,
    agent: Readonly<Agent>,
    modelSource?: CredentialSource,
  ) {
    if (catalog === "namespace") {
      return namespaceImportDriver(harness);
    }
    const drivers = dependencies.enabledPluginDrivers();
    const native = drivers.find((d) => d.harnessId === harness.id);
    if (catalog === "capabilities") {
      const check = (driver: PluginDriver) =>
        checkPluginDiscovery(driver, harness, modelSource, dependencies.dedicatedModelDelivery());
      // Existing selections keep their owner, even after a login change.
      if (agent.pluginDriver) {
        const owner = drivers.find(
          (d) =>
            d.id === agent.pluginDriver?.id &&
            d.implementation === agent.pluginDriver.implementation,
        );
        if (owner && check(owner)) {
          return owner;
        }
      } else if (!native || check(native)?.unavailableReason === "incompatible_login") {
        const alternative = drivers.find((d) => check(d)?.catalog === "namespace");
        if (alternative) {
          return alternative;
        }
      }
    }
    return native ?? dependencies.pluginDriver(harness.id);
  }

  async function withSavedPluginTarget<T>(
    principalId: string,
    namespaceId: string,
    agentId: string,
    use: (
      target: SavedPluginTarget & {
        recheck: <R>(check: (current: SavedPluginTarget) => Promise<R>) => Promise<R>;
      },
    ) => Promise<T>,
    catalog?: "namespace" | "capabilities",
  ): Promise<T> {
    const resource = { kind: "agent" as const, id: agentId, namespaceId };
    const authorizeAgent = async () => {
      await authorize(principalId, "read", resource);
      await authorize(principalId, "update", resource);
    };
    const readMetadata = async (state: PlatformReadView) => {
      const { namespace, agent } = await exactAgent(state, namespaceId, agentId);
      if (agent.status !== "active") {
        throw new AgentDeletingError();
      }
      const metadata = await state.configurations.findConfiguration(
        namespace.id,
        agent.configurationId,
      );
      if (!metadata) {
        throw new ScopeViolationError("The Agent Configuration is unavailable in its Namespace.");
      }
      return { namespace, agent, metadata };
    };
    await authorizeAgent();
    const { metadata } = await read(readMetadata);
    // A Configuration Driver may read Kubernetes. Release the database connection first.
    const configuration = await dependencies.readConfiguration(metadata);
    const recheck = async <R>(check: (current: SavedPluginTarget) => Promise<R>) => {
      await authorizeAgent();
      return read(async (state) => {
        const current = await readMetadata(state);
        if (
          current.metadata.id !== metadata.id ||
          current.metadata.generation !== metadata.generation
        ) {
          throw new ResourceStateConflictError(
            "The Agent Configuration changed. Refresh and retry.",
          );
        }
        const { agent, namespace } = current;
        const harness = {
          id: resolveConfiguredHarnessId(
            configuration.values,
            dependencies.modelPolicyAgent(agent.executionMode),
          ),
          mode: agent.executionMode,
        };
        const binding = harnessAuthBinding(agent.harnessAuth);
        const source =
          catalog === "capabilities" && binding?.method === "credential_source"
            ? await state.credentialSources.findCredentialSource(namespaceId, binding.sourceId)
            : undefined;
        const modelSource =
          source?.ownerCapability === "token_service" && source.state === "ready"
            ? source
            : undefined;
        const driver = selectCatalog(harness, catalog, agent, modelSource);
        pluginOwner(driver, agent);
        return check({
          state,
          namespace,
          agent,
          driver,
          harness,
          ...(modelSource && { modelSource }),
        });
      });
    };
    return recheck((target) => use({ ...target, recheck }));
  }

  async function discoverMcpTools(
    principalId: string,
    namespaceId: string,
    context: DiscoveryContext,
    pluginId: string,
    connection: McpDiscoveryConnection,
    readTools: McpToolReader,
    signal?: AbortSignal,
  ): Promise<PluginCatalogEntry> {
    const authorizeSource = async (
      sourceRef: CredentialSourceReference,
      state: PlatformReadView,
      driver: PluginDriver,
      agent?: Readonly<Agent>,
      release?: PluginConnectionRelease,
    ) => {
      if ((await authorizationDecision(principalId, "operate", sourceRef)).decision.allowed) {
        return;
      }
      const saved =
        agent &&
        (await verifiedSavedPluginBinding(
          state,
          namespaceId,
          driver,
          agent,
          pluginId,
          connection.slot,
          release,
        )) === sourceRef.id;
      if (agent && saved) {
        await authorize(agent.servicePrincipalId, "operate", sourceRef);
      } else {
        await authorize(principalId, "operate", sourceRef);
      }
    };
    const qualifySource = async (
      state: PlatformReadView,
      namespace: Readonly<Namespace>,
      sourceRef: CredentialSourceReference,
    ) => {
      const source = await state.credentialSources.findCredentialSource(namespace.id, sourceRef.id);
      if (source?.ownerCapability !== "token_service" || source.state !== "ready") {
        throw new ResourceStateConflictError(
          "Choose a ready, compatible credential source for this Plugin slot.",
        );
      }
      const template = await dependencies.qualifyPluginCredentialSource(state, namespaceId, source);
      return { source, template };
    };
    const inspect = async ({
      state,
      namespace,
      driver,
      harness,
      agent,
    }: PluginTarget & {
      agent?: Readonly<Agent>;
    }) => {
      const decision = checkPluginDiscovery(driver, harness);
      const release = await discoveryRelease(
        state,
        principalId,
        namespaceId,
        driver,
        pluginId,
        decision?.textSkillsOnly === true,
      );
      if (namespace.status !== "ready") {
        throw new NamespaceNotReadyError();
      }
      let account;
      if (connection.sourceId !== null) {
        const sourceRef = {
          kind: "credential_source" as const,
          id: connection.sourceId,
          namespaceId,
        };
        await authorizeSource(sourceRef, state, driver, agent, release);
        account = { sourceRef, ...(await qualifySource(state, namespace, sourceRef)) };
      }
      const discovery = driver.credentials?.mcpToolDiscovery?.(
        pluginId,
        connection.slot,
        account?.source ?? null,
        account?.template,
        release,
      );
      if (!discovery) {
        throw new ResourceStateConflictError(
          account
            ? "Choose a ready, compatible credential source for this Plugin slot."
            : "Public tool discovery is unavailable for this MCP server.",
        );
      }
      return { driver, harness, decision, release, endpoint: discovery.endpoint, account };
    };
    const readNamespaceTarget = async <R>(use: (target: PluginTarget) => Promise<R>) => {
      if (!("harnessId" in context)) {
        throw new Error("Namespace plugin discovery requires a Harness.");
      }
      await authorize(principalId, "create", { kind: "agent", id: namespaceId, namespaceId });
      return read(async (state) =>
        use({
          state,
          namespace: await exactNamespace(state, namespaceId),
          driver: importedPluginDigest(pluginId)
            ? namespaceImportDriver({ id: context.harnessId, mode: "dedicated" })
            : dependencies.pluginDriver(context.harnessId),
          harness: { id: context.harnessId, mode: "dedicated" },
        }),
      );
    };
    const target =
      "agentId" in context
        ? await withSavedPluginTarget(
            principalId,
            namespaceId,
            context.agentId,
            async (current) => ({
              ...(await inspect(current)),
              recheck: () => current.recheck(inspect),
            }),
            importedPluginDigest(pluginId) ? "namespace" : undefined,
          )
        : { ...(await readNamespaceTarget(inspect)), recheck: () => readNamespaceTarget(inspect) };
    const endpoint = new URL(target.endpoint);
    const mcpMethods = ["POST", "GET", "DELETE"] as const;
    const { account } = target;
    const template = account?.template;
    const allowedMethods =
      template?.mode === "static"
        ? mcpMethods.filter((method) =>
            template.destinations.some(
              (destination) =>
                destination.method === method &&
                destination.host === endpoint.hostname &&
                destination.port === Number(endpoint.port || 443) &&
                pathCovered(endpoint.pathname, destination.path),
            ),
          )
        : mcpMethods;
    const catalogInput = {
      pluginId,
      ...(target.release && { release: target.release, slotId: connection.slot }),
    };
    const entry = await target.driver.getCatalogPlugin?.(catalogInput, signal);
    if (!entry || entry.id !== pluginId) {
      throw new PluginDiscoveryError("invalid_response");
    }
    const selection = { [entry.id]: { enabled: true } };
    const staged = new Set([pluginId]);
    dependencies.validatePluginPlacement(target.driver, selection, target.harness, staged);

    // Keep the qualified endpoint and methods fixed. Recheck the authorities
    // that can change before using custody, sending a request, or returning tools.
    const validateCurrent = async () => {
      const current = await target.recheck();
      if (
        current.driver !== target.driver ||
        !isDeepStrictEqual(current.release, target.release) ||
        current.harness.id !== target.harness.id ||
        current.harness.mode !== target.harness.mode ||
        current.endpoint !== target.endpoint ||
        current.account?.source.tokenServiceInstanceId !== account?.source.tokenServiceInstanceId ||
        current.account?.template.templateId !== template?.templateId ||
        current.account?.template.version !== template?.version
      ) {
        throw new ResourceStateConflictError(
          "The Agent's plugin credential or catalog changed. Refresh and retry.",
        );
      }
      dependencies.validatePluginPlacement(target.driver, selection, target.harness, staged);
    };
    let result: PluginCatalogEntry;
    try {
      await validateCurrent();
      let authentication: PluginDiscoveryAuthentication = {};
      if (account) {
        const { source, sourceRef } = account;
        const owner = dependencies.ownedTokenServiceDriver(source.tokenServiceInstanceId);
        const deadline = AbortSignal.timeout(30_000);
        const operation = signal ? AbortSignal.any([signal, deadline]) : deadline;
        const resolved = await driverOperation(
          () =>
            owner.resolveCredential(
              { sourceRef, tokenServiceInstanceId: source.tokenServiceInstanceId },
              operation,
            ),
          "TokenService",
        );
        operation.throwIfAborted();
        await validateCurrent();
        if (!resolved.credential) {
          throw new PluginDiscoveryError("credentials_rejected");
        }
        authentication = { accessToken: resolved.credential };
      }
      result = await invokePluginDiscovery(
        target.driver,
        async ({ accessToken }) => {
          const names = await readTools(target.endpoint, accessToken ?? null, signal, {
            allowedMethods,
            beforeRequest: validateCurrent,
          });
          const upstreamNames = [...names];
          // Never move a peer's echoed bearer across the Plugin Driver boundary.
          assertDiscoveryResponse(upstreamNames, accessToken);
          const described = await target.driver.getCatalogPlugin?.(
            { ...catalogInput, discoveredMcpToolNames: upstreamNames },
            signal,
          );
          if (!described || described.id !== pluginId || !Array.isArray(described.tools)) {
            throw new PluginDiscoveryError("invalid_response");
          }
          const selected = new Set<string>();
          for (const tool of described.tools) {
            if (
              typeof tool?.id !== "string" ||
              !names.has(tool.id) ||
              selected.has(tool.id) ||
              tool.ownerId !== pluginId
            ) {
              throw new PluginDiscoveryError("invalid_response");
            }
            selected.add(tool.id);
          }
          return described;
        },
        authentication,
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      await validateCurrent();
      throw error;
    }
    await validateCurrent();
    return target.release
      ? {
          ...result,
          selectableWithoutTools: selectableWithoutTools(target.release, target.decision),
        }
      : result;
  }

  async function withSavedAgentPluginCredential<T>(
    principalId: string,
    namespaceId: string,
    agentId: string,
    prepareDiscovery: (
      driver: PluginDriver,
    ) => (authentication: PluginDiscoveryAuthentication) => Promise<T>,
    credentialSource?: CredentialSourceReference,
    signal?: AbortSignal,
  ) {
    const readTarget = () =>
      savedDiscoveryTarget(principalId, namespaceId, agentId, credentialSource);
    const { driver, harness, source, credential } = await readTarget();
    const validateCurrent = async () => {
      const current = await readTarget();
      if (
        current.driver !== driver ||
        !isDeepStrictEqual(current.harness, harness) ||
        !isDeepStrictEqual(current.source, source)
      ) {
        throw new ResourceStateConflictError(
          "The Agent's plugin credential or catalog changed. Refresh and retry.",
        );
      }
    };
    const value = await withPluginDiscoveryCredential(
      principalId,
      namespaceId,
      credential,
      () => driver,
      prepareDiscovery,
      validateCurrent,
      signal,
    );
    // A hosted read can outlive the Agent's selection, even after a valid credential handoff.
    await validateCurrent();
    return { value, driver, harness };
  }

  async function savedDiscoveryTarget(
    principalId: string,
    namespaceId: string,
    agentId: string,
    credentialSource?: CredentialSourceReference,
  ) {
    return withSavedPluginTarget(
      principalId,
      namespaceId,
      agentId,
      async ({ state, namespace, agent, driver, harness }) => {
        if (credentialSource !== undefined && namespace.status !== "ready") {
          throw new NamespaceNotReadyError();
        }
        const target = { driver, harness };
        const decision = checkPluginDiscovery(driver, harness);
        if (!decision || decision.unavailableReason === "unsupported") {
          throw new NotImplementedError(
            "agent_plugins.saved_discovery",
            "Saved plugin discovery is unavailable for this Harness.",
          );
        }
        if (credentialSource === undefined && target.driver.discoveryCredential === "none") {
          return {
            ...target,
            source: undefined,
            credential: {},
          };
        }
        const binding = harnessAuthBinding(agent.harnessAuth);
        if (
          credentialSource !== undefined &&
          target.driver.discoveryCredential !== "none" &&
          (binding?.method !== "credential_source" ||
            binding.sourceId !== credentialSource.id ||
            credentialSource.namespaceId !== namespaceId)
        ) {
          throw new ResourceStateConflictError(
            "The selected credential source is not bound to this Agent's Harness.",
          );
        }
        const reference =
          credentialSource ??
          (binding?.method === "credential_source"
            ? { kind: "credential_source" as const, namespaceId, id: binding.sourceId }
            : undefined);
        if (reference !== undefined) {
          if (reference.namespaceId !== namespaceId) {
            throw new SecretBindingValidationError(
              "Credential-source references must identify the exact Namespace.",
            );
          }
          await authorize(principalId, "operate", reference);
          if (
            credentialSource !== undefined &&
            !(binding?.method === "credential_source" && binding.sourceId === reference.id) &&
            !agent.credentialSources?.some(({ sourceId }) => sourceId === reference.id)
          ) {
            throw new ResourceStateConflictError("Choose a credential source bound to this Agent.");
          }
          await authorize(agent.servicePrincipalId, "operate", reference);
          const source = await state.credentialSources.findCredentialSource(
            namespaceId,
            reference.id,
          );
          if (source?.state !== "ready") {
            throw new ScopeViolationError("The Agent's plugin credential source is unavailable.");
          }
          return { ...target, source, credential: { credentialSource: reference } };
        }
        throw new ResourceStateConflictError(
          "Select a ready TokenService account Source in the Agent draft. Re-enroll a service account token if it is stored as a Secret.",
        );
      },
    );
  }

  return {
    discoverAgentPlugins,
    discoverAgentPluginDetails,
    getSavedAgentPluginPolicyCapabilities,
    discoverSavedAgentPlugins,
    discoverSavedAgentPluginDetails,
  };
}
