import type {
  AgentPluginCredentialSlot,
  DriverConfigurationDescriptor,
  Installation,
  InstallationCapabilities,
  OpenClawConfigurationValue,
} from "@openclaw-enterprise/contracts";

type DriverConfigurationsScenario = {
  installationModelProvider?: boolean;
  installationNestedValues?: boolean;
  installationValuesUnavailable?: boolean;
};

type InstallationScenario = {
  group?: string;
  nativeAdminSetup?: boolean;
  unsupportedProvisioning?: boolean;
  nativeWorkerSupport?: false | NonNullable<InstallationCapabilities["nativeWorkers"]>["support"];
  openclawExecutionModes?: NonNullable<InstallationCapabilities["openclaw"]>["executionModes"];
  embeddedModelSources?: true;
  openclawSettingRefusal?: string;
  sandboxDriverUnavailable?: boolean;
  deviceAuthorization?: true;
  dedicatedModelDelivery?: "direct" | "interceptor" | "proxy" | null;
  modelCredentialSourcePresets?: InstallationCapabilities["modelCredentialSourcePresets"];
  pluginCatalogs?: InstallationCapabilities["pluginCatalogs"];
  pluginCapabilities?: NonNullable<
    InstallationCapabilities["pluginCatalogs"]
  >[number]["pluginPolicies"] & {
    credentialSlots?: readonly AgentPluginCredentialSlot[];
  };
  pluginDiscoveryCredential?: "required" | "none";
};

export function installationDriverConfigurations(scenario: DriverConfigurationsScenario): {
  configurations: DriverConfigurationDescriptor[];
} {
  return {
    configurations: [
      ...(scenario.installationModelProvider
        ? ([
            {
              capability: "compute",
              driverId: "kubernetes-compute",
              implementation: "kubernetes",
              scope: "installation",
              key: "startup",
              binding: "installation-startup",
              configurationSchema: {
                type: "object",
                properties: {
                  runtime: {
                    type: "object",
                    properties: {
                      modelProvider: {
                        type: "object",
                        properties: {
                          protocol: { type: "string" },
                          baseUrl: { type: "string" },
                          supportsStandaloneWebSearch: { type: "boolean" },
                        },
                      },
                    },
                  },
                },
              },
              startupConfiguration: {
                runtime: {
                  modelProvider: {
                    protocol: "openai-responses",
                    baseUrl: "https://models.example.com/v1",
                    supportsStandaloneWebSearch: false,
                  },
                },
              },
              actions: {},
            },
          ] satisfies DriverConfigurationDescriptor[])
        : []),
      ...(scenario.installationNestedValues
        ? ([
            {
              capability: "configuration",
              driverId: "config-example-package",
              implementation: "example-configuration-driver",
              scope: "installation",
              key: "startup",
              binding: "installation-startup",
              configurationSchema: {
                type: "object",
                properties: { operatorResources: { writeOnly: true } },
              },
              startupConfiguration: {
                endpoint: "/configuration/read",
                optionalValues: {
                  enabled: false,
                  capacity: 0,
                  fallback: null,
                  emptyText: "",
                  list: [],
                  record: {},
                  ["customfield".repeat(8)]: "configurationvalue".repeat(20),
                  nested: Array.from({ length: 12 }).reduce<OpenClawConfigurationValue>(
                    (value, _, index) => ({ [`level${index + 1}`]: [value] }),
                    "Nested leaf",
                  ),
                },
                operatorResources: "[redacted]",
                workerGroups: Array.from({ length: 8 }, (_, index) => ({
                  name: `Group ${index + 1}`,
                  routes: ["/workspace/read", "/workspace/write"],
                  description:
                    index === 0 ? "<b>Literal configuration text</b>" : "Configured worker group",
                })),
              },
              actions: {},
            },
          ] satisfies DriverConfigurationDescriptor[])
        : []),
      {
        capability: "sandbox",
        driverId: "sandbox-openshell",
        implementation: "openshell",
        scope: "installation",
        key: "startup",
        binding: "installation-startup",
        configurationSchema: {
          type: "object",
          ...(scenario.installationValuesUnavailable ? { writeOnly: true } : {}),
          additionalProperties: false,
          properties: {
            gateway: {
              type: "object",
              properties: {
                managedPluginMiddleware: { type: "string", pattern: "^https://" },
              },
            },
            kubernetes: {
              type: "object",
              properties: {
                sandboxDataMount: {
                  type: "object",
                  properties: {
                    mountPath: { type: "string" },
                    subPath: { type: "string" },
                    readOnly: { type: "boolean" },
                  },
                },
              },
            },
          },
        },
        ...(scenario.installationValuesUnavailable
          ? {}
          : {
              startupConfiguration: {
                gateway: {},
                kubernetes: {
                  sandboxDataMount: {
                    mountPath: "/sandbox/oce/workspace",
                    subPath: "workspace",
                    readOnly: false,
                  },
                },
              },
            }),
        actions: {},
      },
      {
        capability: "credential_proxy",
        driverId: "openshell-proxy",
        implementation: "openshell",
        scope: "installation",
        key: "startup",
        binding: "installation-startup",
        configurationSchema: {
          type: "object",
          additionalProperties: false,
          properties: {},
        },
        startupConfiguration: {},
        actions: {},
      },
      {
        capability: "iam",
        driverId: "native-iam",
        implementation: "native",
        scope: "installation",
        key: "startup",
        binding: "installation-startup",
        configurationSchema: {
          type: "object",
          ...(scenario.installationValuesUnavailable ? { writeOnly: true } : {}),
          additionalProperties: false,
          properties: {},
        },
        ...(scenario.installationValuesUnavailable ? {} : { startupConfiguration: {} }),
        actions: {},
      },
    ],
  };
}

export const curatedPluginDeployment = {
  requirement:
    "You can browse this catalog with an API key. To use these plugins, sign in with ChatGPT or choose a service account token.",
};

function installationPluginCatalogs({
  pluginCapabilities,
  pluginDiscoveryCredential = "required",
}: InstallationScenario): NonNullable<InstallationCapabilities["pluginCatalogs"]> {
  if (!pluginCapabilities) {
    return [];
  }
  const { credentialSlots, ...pluginPolicies } = pluginCapabilities;
  if (pluginPolicies.driver.implementation === "occ/openclaw-plugin") {
    const noOverrides = { enabled: false, approval: [], reviewer: [] };
    return [
      {
        harnessId: "openclaw",
        pluginPolicies,
        pluginDiscovery: { credential: "none", catalog: "combined" },
      },
      {
        harnessId: "codex",
        pluginPolicies: {
          driver: pluginPolicies.driver,
          driverPolicySchema: pluginPolicies.driverPolicySchema,
          approvers: { agent: true, plugin: false, tools: false },
          toolDefaults: noOverrides,
          tools: noOverrides,
        },
        pluginDiscovery: { credential: "none", catalog: "namespace" },
      },
    ];
  }
  return [
    {
      harnessId: "codex",
      pluginPolicies,
      pluginDiscovery: { credential: pluginDiscoveryCredential, catalog: "default" },
      ...(pluginDiscoveryCredential === "none" && { pluginDeployment: curatedPluginDeployment }),
    },
  ];
}

export function installationFixture(
  scenario: InstallationScenario,
  createdAt: Installation["createdAt"],
): Installation {
  const {
    dedicatedModelDelivery = scenario.group === "Pages/Create Agent" ||
    scenario.group === "Components/Credentials" ||
    scenario.group === "Pages/Agent detail"
      ? "proxy"
      : undefined,
  } = scenario;
  const modelCredentialSourcePresets: InstallationCapabilities["modelCredentialSourcePresets"] =
    scenario.modelCredentialSourcePresets ??
    (dedicatedModelDelivery === "proxy" ? ["openai", "codex-pat"] : undefined);
  return {
    id: "ins_00000000-0000-4000-8000-000000000001",
    name: "Demo installation",
    createdAt,
    capabilities: {
      ...(scenario.nativeAdminSetup ? { nativeAdmin: true } : {}),
      ...(scenario.unsupportedProvisioning === true
        ? {}
        : { agentProvisioning: { executionModes: ["dedicated"] } }),
      ...(scenario.nativeWorkerSupport === false
        ? {}
        : { nativeWorkers: { support: scenario.nativeWorkerSupport ?? "pinned-runtime" } }),
      ...(scenario.openclawExecutionModes === undefined
        ? {}
        : {
            openclaw: {
              executionModes: scenario.openclawExecutionModes,
              ...(scenario.embeddedModelSources ? { embeddedModelSources: true } : {}),
              ...(scenario.openclawSettingRefusal
                ? { settingRefusals: { dedicated: scenario.openclawSettingRefusal } }
                : {}),
              ...(scenario.sandboxDriverUnavailable ? { sandboxDriverUnavailable: true } : {}),
            },
          }),
      ...(scenario.deviceAuthorization ? { deviceAuthorization: true } : {}),
      ...(dedicatedModelDelivery ? { dedicatedModelDelivery } : {}),
      ...(modelCredentialSourcePresets ? { modelCredentialSourcePresets } : {}),
      pluginCatalogs: scenario.pluginCatalogs ?? installationPluginCatalogs(scenario),
    },
  };
}
