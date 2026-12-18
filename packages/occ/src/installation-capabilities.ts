import { admitsOpenClawExecutionMode } from "./agent-harness-topology.ts";
import type {
  HarnessExecutionMode,
  Installation,
  InstallationCapabilities,
  PluginDriver,
  SandboxDriver,
  TokenServiceDriver,
} from "@openclaw-enterprise/contracts";
import { HARNESS_EXECUTION_MODES, PLUGIN_CATALOG_HARNESSES } from "@openclaw-enterprise/contracts";
import { immutableCopy } from "@openclaw-enterprise/utils";
import type { ControllerAuthority } from "./controller-authority.ts";
import type { ControllerTransactions } from "./controller-transactions.ts";
import { supportsCatalogDiscovery } from "./driver-registry.ts";
import { ConfigurationHarnessError, DependencyUnavailableError } from "./errors.ts";
import type { NativeWorkerSupportSource } from "./native-worker-support.ts";
import { exactNamespace, namespaceIdentity } from "./resource-scope.ts";

interface InstallationCapabilityDependencies {
  readonly supportsSavedModelProviders: boolean;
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
  const modelCredentialSourcePresets = dependencies.modelCredentialSourcePresets();
  const delivery = {
    ...(modelCredentialSourcePresets?.length
      ? { modelCredentialSourcePresets: [...modelCredentialSourcePresets] }
      : {}),
    ...(dedicatedModelDelivery && { dedicatedModelDelivery }),
    ...(dedicatedModelDelivery === "proxy" &&
      dependencies.supportsSavedModelProviders && { savedModelProviders: true as const }),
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
    savedModelProviders: _savedModelProviders,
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
  // Keep the default Driver first for clients that show a single catalog.
  const drivers = dependencies.enabledPluginDrivers();
  const catalogs = PLUGIN_CATALOG_HARNESSES.flatMap((harnessId) =>
    [...drivers]
      .sort((a, b) => Number(b.harnessId === harnessId) - Number(a.harnessId === harnessId))
      .flatMap((driver) => {
        const support = driver.catalogForHarness?.({ id: harnessId, mode: "dedicated" });
        if (!support && driver.harnessId !== harnessId) {
          return [];
        }
        return [
          {
            harnessId,
            pluginPolicies: {
              driver: { id: driver.id, implementation: driver.implementation },
              ...(support?.policyCapabilities ?? driver.policyCapabilities),
            },
            ...(supportsCatalogDiscovery(driver) && {
              pluginDiscovery: {
                catalog: driver.catalogKind ?? ("default" as const),
                credential: driver.discoveryCredential ?? ("required" as const),
              },
            }),
          },
        ];
      }),
  );
  return {
    ...declared,
    ...delivery,
    openclaw: { ...openclaw, ...delivery.openclaw },
    ...(nativeWorkers && { nativeWorkers: { support: nativeWorkers } }),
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
   * there but cannot read the Installation, such as a Default user (RFC-0026).
   */
  async function getNamespaceAgentCapabilities(
    principalId: string,
    namespaceId: string,
  ): Promise<Readonly<InstallationCapabilities>> {
    namespaceIdentity(namespaceId);
    await dependencies.authority.authorize(principalId, "create", {
      kind: "agent",
      namespaceId,
      id: namespaceId,
    });
    await dependencies.transactions.read((state) => exactNamespace(state, namespaceId));
    return immutableCopy(await readCapabilities());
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
