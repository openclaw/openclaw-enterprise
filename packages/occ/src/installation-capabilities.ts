import { admitsOpenClawExecutionMode } from "./agent-harness-topology.ts";
import type {
  HarnessExecutionMode,
  Installation,
  InstallationCapabilities,
  PluginDriver,
  SandboxDriver,
  TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { HARNESS_EXECUTION_MODES } from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { ConfigurationHarnessError, DependencyUnavailableError } from "./errors.ts";
import type { NativeWorkerSupportSource } from "./native-worker-support.ts";
import { checkPluginDiscovery } from "./plugin-discovery.ts";
import { exactNamespace, namespaceIdentity } from "./resource-scope.ts";

interface InstallationCapabilityDependencies {
  readonly dedicatedModelDelivery?: NonNullable<
    import("./agent-credential-delivery.ts").CredentialDeliveryPolicy["dedicatedModelDelivery"]
  >;
  readonly enabledPluginDrivers: () => readonly PluginDriver[];
  readonly sandboxDriver: () => SandboxDriver | undefined;
  readonly tokenServiceDriver: () => TokenServiceDriver | undefined;
  readonly supportsStartupModelSources: (owner: TokenServiceDriver) => boolean;
  readonly modelCredentialSourcePresets: () => InstallationCapabilities["modelCredentialSourcePresets"];
}

function readModelCapabilities(
  nativeWorkerSupport: NativeWorkerSupportSource | undefined,
  dependencies: InstallationCapabilityDependencies,
) {
  const openclaw = openClawExecutionModes(nativeWorkerSupport, dependencies.sandboxDriver);
  const owner = dependencies.tokenServiceDriver();
  // Direct and interceptor startup both need a readable copy. A native Proxy
  // can deliver a Provider credential without giving OCC that access.
  const startup = owner && dependencies.supportsStartupModelSources(owner);
  const embeddedModelSources = startup && openclaw.executionModes.includes("embedded");
  const placement =
    owner && !openclaw.sandboxDriverUnavailable
      ? dependencies.dedicatedModelDelivery?.(dependencies.sandboxDriver())
      : undefined;
  const dedicatedModelDelivery = placement === "proxy" || startup ? placement : undefined;
  const deviceAuthorization =
    typeof owner?.startDeviceAuthorization === "function" &&
    typeof owner.pollDeviceAuthorization === "function";
  const delivery = {
    ...(dedicatedModelDelivery && { dedicatedModelDelivery }),
    ...(deviceAuthorization && { deviceAuthorization: true as const }),
    openclaw: {
      executionModes: openclaw.executionModes,
      ...(embeddedModelSources && { embeddedModelSources: true as const }),
    },
  };
  return { delivery, openclaw };
}

async function readInstallationCapabilities(
  installation: Readonly<Installation>,
  nativeWorkerSupport: NativeWorkerSupportSource | undefined,
  dependencies: InstallationCapabilityDependencies,
): Promise<InstallationCapabilities> {
  // Report dedicated native worker support only when admission allows that execution mode.
  // sandboxDriverUnavailable distinguishes a temporary outage from an unsupported mode.
  const {
    dedicatedModelDelivery: _delivery,
    nativeWorkers: _unchecked,
    openclaw: _derived,
    pluginCatalogs: _catalogs,
    deviceAuthorization: _deviceAuthorization,
    modelCredentialSourcePresets: _modelCredentialSourcePresets,
    ...declared
  } = installation.capabilities ?? {};
  const { delivery, openclaw } = readModelCapabilities(nativeWorkerSupport, dependencies);
  const nativeWorkers = openclaw.executionModes.includes("dedicated")
    ? nativeWorkerSupport
    : undefined;
  const catalogs = dependencies.enabledPluginDrivers().flatMap((driver) =>
    (["openclaw", "codex"] as const).flatMap((harnessId) => {
      const harness = { id: harnessId, mode: "dedicated" as const };
      const decision = checkPluginDiscovery(driver, harness);
      if (!decision || decision.unavailableReason === "unsupported") {
        return [];
      }
      // A draft can change logins before an Agent exists. Project the same check used on saved Agents.
      const incompatibleLogins = (["api_key", "codex_account"] as const).filter(
        (login) =>
          checkPluginDiscovery(driver, harness, login)?.unavailableReason === "incompatible_login",
      );
      return [
        {
          harnessId,
          pluginPolicies: {
            driver: { id: driver.id, implementation: driver.implementation },
            ...(decision.policyCapabilities ?? driver.policyCapabilities),
          },
          ...(driver.discoverCatalog &&
            driver.getCatalogPlugin && {
              pluginDiscovery: {
                catalog: decision.catalog,
                credential: driver.discoveryCredential ?? "required",
                ...(incompatibleLogins.length && { incompatibleLogins }),
              },
            }),
        },
      ];
    }),
  );
  const modelCredentialSourcePresets = dependencies.modelCredentialSourcePresets();
  return {
    ...declared,
    ...delivery,
    openclaw: { ...openclaw, ...delivery.openclaw },
    ...(nativeWorkers && { nativeWorkers: { support: nativeWorkers } }),
    ...(modelCredentialSourcePresets?.length ? { modelCredentialSourcePresets } : {}),
    ...(catalogs.length > 0 ? { pluginCatalogs: catalogs } : {}),
  };
}

/**
 * The OpenClaw execution modes this Installation's Sandbox Driver and runtime let an Agent
 * deploy. A selected Sandbox Driver that is unavailable admits none until it returns.
 */
function openClawExecutionModes(
  nativeWorkerSupport: NativeWorkerSupportSource | undefined,
  sandboxDriver: InstallationCapabilityDependencies["sandboxDriver"],
): {
  executionModes: HarnessExecutionMode[];
  settingRefusals?: Partial<Record<HarnessExecutionMode, string>>;
  sandboxDriverUnavailable?: true;
} {
  let sandbox: SandboxDriver | undefined;
  try {
    sandbox = sandboxDriver();
  } catch (error) {
    if (error instanceof DependencyUnavailableError) {
      return { executionModes: [], sandboxDriverUnavailable: true };
    }
    throw error;
  }
  const executionModes: HarnessExecutionMode[] = [];
  const settingRefusals: Partial<Record<HarnessExecutionMode, string>> = {};
  for (const mode of HARNESS_EXECUTION_MODES) {
    const admission = admitsOpenClawExecutionMode(sandbox, mode, nativeWorkerSupport);
    if (admission === true) {
      executionModes.push(mode);
    } else if (
      mode === "dedicated" &&
      admission instanceof ConfigurationHarnessError &&
      sandbox?.supportsHarnessExecutionMode.openclaw[mode].reason !== undefined
    ) {
      // Report the admission message when a Sandbox setting prevents dedicated execution.
      settingRefusals[mode] = admission.message;
    }
  }
  return {
    executionModes,
    ...(Object.keys(settingRefusals).length ? { settingRefusals } : {}),
  };
}

interface InstallationCapabilityQueryDependencies extends InstallationCapabilityDependencies {
  readonly installation: Readonly<Installation>;
  readonly nativeWorkers: NativeWorkerSupportSource | undefined;
  readonly authority: Pick<ControllerAuthority, "authorize">;
  readonly transactions: Pick<ControllerTransactions, "read">;
}

export function createInstallationCapabilityQueries(
  dependencies: InstallationCapabilityQueryDependencies,
) {
  const readCapabilities = () =>
    readInstallationCapabilities(
      dependencies.installation,
      dependencies.nativeWorkers,
      dependencies,
    );

  async function getInstallation(principalId: string): Promise<Readonly<Installation>> {
    await dependencies.authority.authorize(principalId, "read", {
      kind: "installation",
      id: dependencies.installation.id,
    });
    return immutableCopy({ ...dependencies.installation, capabilities: await readCapabilities() });
  }

  /**
   * The capabilities Agent creation in a Namespace needs, for a caller who may create Agents
   * there but cannot read the Installation, such as a Default user (RFC-0026). Browser access
   * is available to resource owners; guided provisioning still requires Installation administration.
   */
  async function getNamespaceAgentCapabilities(
    principalId: string,
    namespaceId: string,
  ): Promise<Readonly<Omit<InstallationCapabilities, "agentProvisioning">>> {
    namespaceIdentity(namespaceId);
    await dependencies.authority.authorize(principalId, "create", {
      kind: "agent",
      namespaceId,
      id: namespaceId,
    });
    await dependencies.transactions.read((state) => exactNamespace(state, namespaceId));
    const { agentProvisioning: _administratorOnly, ...capabilities } = await readCapabilities();
    return immutableCopy(capabilities);
  }

  // An editor needs the same placement decision as Create, without permission to
  // read the Installation or access to unrelated Driver settings.
  function modelDeliveryForAgent() {
    try {
      const { delivery } = readModelCapabilities(dependencies.nativeWorkers, dependencies);
      return delivery.dedicatedModelDelivery || delivery.openclaw.embeddedModelSources
        ? delivery
        : undefined;
    } catch (error) {
      // Unavailable placement must not hide unrelated Agent actions such as Stop.
      if (error instanceof DependencyUnavailableError) {
        return undefined;
      }
      throw error;
    }
  }

  return { getInstallation, getNamespaceAgentCapabilities, modelDeliveryForAgent };
}
