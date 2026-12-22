import { AsyncLocalStorage } from "node:async_hooks";
import type { PlatformReadView } from "./ports/platform-read-view.ts";
import { driverOperation } from "./driver-operation.ts";
import { CHANNEL_SOURCE_RESOLUTION_TIMEOUT_MS } from "./channel-secret-bindings.ts";
import {
  requireCredentialDelivery,
  type CredentialDeliveryPolicy,
} from "./agent-credential-delivery.ts";
import type {
  Agent,
  SandboxDriver,
  ChannelCredentialReader,
  ChannelDriver,
  ComputeDriver,
  Configuration,
  ConfigurationDriver,
  CredentialSourceReference,
  OpenClawConfigurationDocument,
  SecretBindings,
  CredentialSource,
  TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { exactConfiguration, storedSecretBindings } from "./configuration-operations.ts";
import { enabledChannelEntries } from "./channel-secret-bindings.ts";
import { configurationSettingMessage, keyedSettingPath } from "./environment-references.ts";
import {
  ChannelCredentialError,
  ConfigurationHarnessError,
  ResourceConflictError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import type { DeployAgentInput } from "./deployment-authorization.ts";
import { unchangedDriver, type DriverRegistry } from "./driver-registry.ts";
import { exactNamespace, lockNamespace } from "./resource-scope.ts";

type DeploymentConfigurationMetadata = Readonly<
  Pick<Configuration, "id" | "namespaceId" | "kind" | "generation" | "createdAt" | "secretBindings">
>;

export interface PreparedDeploymentChannels {
  readonly configuration: Readonly<Configuration>;
  readonly configurationDriver: ConfigurationDriver;
  /** Every installed Channel Driver, in composition order, and the validator each exposed. */
  readonly channels: readonly ChannelDriver[];
  readonly channelValidators: readonly ChannelDriver["validateCredentials"][];
}

type ChannelOutcome = { readonly error: Error } | undefined;
interface ChannelValidation {
  readonly completed: Promise<ChannelOutcome>;
}

interface DeploymentChannelUse {
  readonly target: { readonly kind: "agent"; readonly namespaceId: string; readonly id: string };
  readonly prepared: PreparedDeploymentChannels;
}

interface DeploymentChannelDependencies {
  readonly credentialPolicy: CredentialDeliveryPolicy;
  readonly sandboxDriver: () => SandboxDriver | undefined;
  readonly hasRegistryRepositorySource: (agent: Readonly<Agent>) => boolean;
  readonly transactions: Pick<ControllerTransactions, "read" | "hasContext" | "transact">;
  readonly authority: Pick<ControllerAuthority, "authorize" | "holdAuthority">;
  readonly drivers: Pick<
    DriverRegistry,
    | "selection"
    | "hasChannelDrivers"
    | "installedChannelDrivers"
    | "installedChannelProviders"
    | "ownsChannelDriverSet"
    | "channelDriver"
  >;
  readonly requireGatewaySourceDelivery: (instanceId: string) => {
    owner: TokenServiceDriver;
    compute: ComputeDriver;
  };
  readonly configurationDriver: () => ConfigurationDriver;
  readonly requireBundledChannelBindings: (
    values: OpenClawConfigurationDocument,
    bindings: SecretBindings,
  ) => void;
}

export function createDeploymentChannelChecks(dependencies: DeploymentChannelDependencies) {
  async function authorizeDeploymentChannelUse(
    principalId: string,
    { target, prepared }: DeploymentChannelUse,
  ) {
    await dependencies.authority.authorize(principalId, "deploy", target);
    await dependencies.authority.authorize(principalId, "read", {
      kind: "configuration",
      id: prepared.configuration.id,
      namespaceId: target.namespaceId,
    });
  }

  async function assertCurrentDeploymentSource(
    state: PlatformReadView,
    deployment: DeploymentChannelUse,
    binding: string,
    source: CredentialSourceReference,
  ): Promise<void> {
    const agent = await state.agents.findAgent(deployment.target.namespaceId, deployment.target.id);
    if (agent === undefined) {
      throw new ScopeViolationError("The Agent does not belong to the exact Namespace.");
    }
    if (agent.executionMode !== "dedicated") {
      throw new ResourceStateConflictError(
        "Channel Source bindings require a dedicated Agent workload.",
      );
    }
    const configuration = await state.configurations.findConfiguration(
      deployment.target.namespaceId,
      agent.configurationId,
    );
    const current = configuration?.secretBindings?.[binding]?.source;
    if (
      agent.configurationId !== deployment.prepared.configuration.id ||
      configuration?.generation !== deployment.prepared.configuration.generation ||
      current?.kind !== "credential_source" ||
      current.namespaceId !== source.namespaceId ||
      current.id !== source.id
    ) {
      throw new ResourceStateConflictError(
        "The Agent or Configuration changed after Channel validation was prepared.",
      );
    }
  }

  async function validateSourceCredential(
    source: CredentialSourceReference,
    binding: string,
    path: string,
    captureProvider: (value: string) => () => ChannelValidation,
    principalId: string,
    use: DeploymentChannelUse | (() => Promise<void>),
  ): Promise<void> {
    const authorizeUse =
      typeof use === "function" ? use : () => authorizeDeploymentChannelUse(principalId, use);
    const authorizeOperate = () => dependencies.authority.authorize(principalId, "operate", source);
    const find = (state: PlatformReadView) =>
      state.credentialSources.findCredentialSource(source.namespaceId, source.id);
    const readySource = (current: Readonly<CredentialSource> | undefined) => {
      if (current === undefined || current.type !== "static" || current.state !== "ready") {
        throw new ResourceStateConflictError(
          "Channel credentials require a ready static TokenService Credential Source.",
        );
      }
      return current;
    };
    await authorizeUse();
    await authorizeOperate();
    const selected = readySource(
      await dependencies.transactions.read(async (state) => {
        await exactNamespace(state, source.namespaceId);
        return find(state);
      }),
    );
    const { owner, compute } = dependencies.requireGatewaySourceDelivery(
      selected.tokenServiceInstanceId,
    );
    const currentSource = (current: Readonly<CredentialSource> | undefined) => {
      const active = readySource(current);
      const qualified = dependencies.requireGatewaySourceDelivery(active.tokenServiceInstanceId);
      if (
        active.tokenServiceInstanceId !== selected.tokenServiceInstanceId ||
        qualified.owner !== owner ||
        qualified.compute !== compute
      ) {
        throw new ChannelCredentialError("unavailable", path);
      }
    };
    async function verifyLockedSource(state: PlatformReadView) {
      if (typeof use === "function") {
        await authorizeUse();
        await authorizeOperate();
      } else {
        await authorizeOperate();
        await authorizeUse();
        await assertCurrentDeploymentSource(state, use, binding, source);
      }
      currentSource(await find(state));
    }
    const resolve = AsyncLocalStorage.bind(async () => {
      try {
        return {
          resolved: await driverOperation(
            () =>
              owner.resolveCredential(
                { sourceRef: source, tokenServiceInstanceId: selected.tokenServiceInstanceId },
                AbortSignal.timeout(CHANNEL_SOURCE_RESOLUTION_TIMEOUT_MS),
              ),
            "TokenService",
          ),
        };
      } catch {
        return { error: new ChannelCredentialError("unavailable", path) };
      }
    });
    let completed: ReturnType<typeof resolve> | undefined;
    if (typeof use === "function") {
      await authorizeUse();
      await authorizeOperate();
      completed = resolve();
    } else {
      try {
        await dependencies.transactions.transact(
          async (state) => {
            await dependencies.authority.holdAuthority(state);
            await lockNamespace(state, source.namespaceId);
            await verifyLockedSource(state);
            completed = resolve();
          },
          { readCommitted: true },
        );
      } catch (error) {
        await completed;
        throw error;
      }
    }
    if (completed === undefined) {
      throw new ChannelCredentialError("unavailable", path);
    }
    const resolution = await completed;
    if (resolution.error !== undefined) {
      throw resolution.error;
    }
    const resolved = resolution.resolved;
    if (
      typeof resolved.credential !== "string" ||
      resolved.credential.length === 0 ||
      typeof resolved.version !== "string" ||
      resolved.version.trim().length === 0
    ) {
      throw new ChannelCredentialError("unavailable", path);
    }
    const startProvider = captureProvider(resolved.credential);
    let validation: ChannelValidation | undefined;
    try {
      validation = await dependencies.transactions.transact(
        async (state) => {
          await dependencies.authority.holdAuthority(state);
          await lockNamespace(state, source.namespaceId);
          await verifyLockedSource(state);
          // Start the validator under the authorization locks, then release them before waiting.
          validation = startProvider();
          return validation;
        },
        { readCommitted: true },
      );
    } catch (error) {
      await validation?.completed;
      throw error;
    }
    const outcome = await validation.completed;
    if (outcome?.error !== undefined) {
      throw outcome.error;
    }
  }

  async function validateChannelCredentials(
    principalId: string,
    namespaceId: string,
    configuration: Pick<Configuration, "values" | "secretBindings">,
    use: DeploymentChannelUse | (() => Promise<void>),
  ): Promise<void> {
    const drivers =
      typeof use === "function"
        ? dependencies.drivers.installedChannelDrivers()
        : use.prepared.channels;
    const validators =
      typeof use === "function"
        ? drivers.map((driver) => driver.validateCredentials)
        : use.prepared.channelValidators;
    if (validators.every((validator) => validator === undefined)) {
      return;
    }
    if (dependencies.transactions.hasContext()) {
      throw new ResourceConflictError(
        "Channel validation must run outside a controller transaction.",
      );
    }
    const bindings = storedSecretBindings(configuration.secretBindings);
    const withSecret: ChannelCredentialReader = async (binding, path, validate) => {
      const source = bindings[binding]?.source;
      if (source?.kind !== "credential_source") {
        throw new ChannelCredentialError("binding_required", path);
      }
      if (source.namespaceId !== namespaceId) {
        throw new ScopeViolationError("Credential references cannot cross Namespaces.");
      }
      // Capture the provider's original async context before entering the controller unit.
      // It starts under authorization locks, but its response is awaited after they release.
      const captureProvider = (value: string) => {
        const send = AsyncLocalStorage.bind(async (): Promise<ChannelOutcome> => {
          try {
            await validate(value);
            return undefined;
          } catch (error) {
            return {
              error:
                error instanceof ChannelCredentialError
                  ? error
                  : new ChannelCredentialError("unavailable", path),
            };
          }
        });
        return (): ChannelValidation => {
          if (typeof use !== "function") {
            assertPreparedDeploymentDrivers(use.prepared);
          }
          return { completed: send() };
        };
      };

      await validateSourceCredential(source, binding, path, captureProvider, principalId, use);
    };
    // Each Driver checks only its own provider section, so every installed validator runs.
    for (const [index, driver] of drivers.entries()) {
      const validator = validators[index];
      if (validator !== undefined) {
        await Reflect.apply(validator, driver, [configuration.values, withSecret]);
      }
    }
  }

  async function prepareOrdinaryDeploymentChannels(
    principalId: string,
    input: DeployAgentInput,
  ): Promise<PreparedDeploymentChannels | undefined> {
    if (!dependencies.drivers.hasChannelDrivers()) {
      return undefined;
    }
    await dependencies.authority.authorize(principalId, "deploy", {
      kind: "agent",
      id: input.agentId,
      namespaceId: input.namespaceId,
    });
    const { agent, metadata } = await dependencies.transactions.read(async (state) => {
      const agent = await state.agents.findAgent(input.namespaceId, input.agentId);
      if (agent === undefined) {
        throw new ScopeViolationError("The Agent does not belong to the exact Namespace.");
      }
      await dependencies.authority.authorize(principalId, "read", {
        kind: "configuration",
        id: agent.configurationId,
        namespaceId: input.namespaceId,
      });
      const metadata = await state.configurations.findConfiguration(
        input.namespaceId,
        agent.configurationId,
      );
      return { agent, metadata };
    });
    return prepareDeploymentChannels(agent, metadata, input.development === true);
  }

  async function prepareDeploymentChannels(
    agent: Readonly<Agent>,
    metadata: DeploymentConfigurationMetadata | undefined,
    development: boolean,
  ): Promise<PreparedDeploymentChannels> {
    if (metadata?.kind !== "agent") {
      throw new ScopeViolationError("The Agent Configuration is unavailable.");
    }
    // Channel validation can read Sources and contact the provider before locked admission.
    requireCredentialDelivery(
      dependencies.credentialPolicy,
      dependencies.sandboxDriver(),
      agent,
      development,
      dependencies.hasRegistryRepositorySource(agent),
    );
    const configurationDriver = dependencies.configurationDriver();
    const configuration = exactConfiguration(
      await driverOperation(() => configurationDriver.read(metadata)),
      metadata,
    );
    // Before the Channel Driver, which reads only an env SecretRef and answers any other channel
    // credential form with its generic binding refusal: the bundled Kubernetes channel rule, then
    // the Configuration Driver's rules, in save's order (finding 2520). Deployment applies them
    // again below. A stored Configuration that predates a rule gets the message its next save
    // would, as provisioning does (findings 2506, 2516).
    dependencies.requireBundledChannelBindings(
      configuration.values,
      configuration.secretBindings ?? {},
    );
    await configurationDriver.validate(configuration);
    const channels = dependencies.drivers.installedChannelDrivers();
    return {
      configuration,
      configurationDriver,
      channels,
      channelValidators: channels.map((driver) => driver.validateCredentials),
    };
  }
  async function validatePreparedChannels(
    principalId: string,
    { namespaceId, agentId }: DeployAgentInput,
    prepared: PreparedDeploymentChannels,
  ) {
    await validateChannelCredentials(principalId, namespaceId, prepared.configuration, {
      target: { kind: "agent", id: agentId, namespaceId },
      prepared,
    });
  }

  function assertPreparedDeploymentDrivers(prepared: PreparedDeploymentChannels): void {
    const configuration = dependencies.drivers.selection("configuration");
    const channels = dependencies.drivers.installedChannelDrivers();
    if (
      configuration?.driver !== prepared.configurationDriver ||
      !unchangedDriver(configuration) ||
      channels.length !== prepared.channels.length ||
      channels.some(
        (driver, index) =>
          driver !== prepared.channels[index] ||
          driver.validateCredentials !== prepared.channelValidators[index],
      )
    ) {
      throw new ResourceStateConflictError(
        "The selected Drivers changed after guarded validation.",
      );
    }
  }

  // Every Compute: an enabled channel needs an installed Channel Driver, or OCC can neither check
  // its credentials nor own its egress. Kubernetes Compute also refuses it at Configuration save.
  // Only a controller that owns the Installation's Channel Driver set applies this: the API, for
  // deployment and provisioning requests. The provisioning worker has no Channel Drivers, since
  // it cannot reach provider egress, and admits only work the API already checked.
  function assertEnabledChannelsInstalled(values: OpenClawConfigurationDocument): void {
    if (!dependencies.drivers.ownsChannelDriverSet()) {
      return;
    }
    const installed = dependencies.drivers.installedChannelProviders();
    for (const provider of enabledChannelEntries(values)) {
      if (dependencies.drivers.channelDriver(provider) === undefined) {
        // The same message as Kubernetes Compute's save-time rule.
        throw new ConfigurationHarnessError(
          configurationSettingMessage(
            keyedSettingPath("channels", provider),
            installed.length === 0
              ? "is not a supported channel: install its Channel Driver, or set its enabled to false"
              : `is not a supported channel: use ${installed.join(" or ")}, or set its enabled to false`,
          ),
        );
      }
    }
  }

  return {
    assertEnabledChannelsInstalled,
    validateChannelCredentials,
    prepareOrdinaryDeploymentChannels,
    validatePreparedChannels,
    prepareDeploymentChannels,
    assertPreparedDeploymentDrivers,
  };
}
