import assert from "node:assert/strict";
import type {
  Agent,
  ComputeDriver,
  ConfigurationReference,
  OpenClawConfigurationDocument,
  PermissionAction,
  ResourceRef,
  ResourceKind,
} from "@openclaw-enterprise/contracts";
import { NativeIAMDriver, type NativeIAMState } from "../../packages/iam/src/index.ts";
import {
  InMemoryPlatformState,
  OpenClawController,
  type ControllerOptions,
} from "../../packages/occ/src/index.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import {
  createDevelopmentComputeDriver,
  registerAndSelectDrivers,
} from "../helpers/development.ts";
import { grantRole, principalIAMState } from "../helpers/iam-grants.ts";

export const administrator = "principal-configuration-administrator";
export const deployOnly = "principal-configuration-deploy-only";
export const installation = Object.freeze({
  id: "installation-configuration-occ",
  name: "Configuration OCC conformance",
  createdAt: "2026-08-19T00:00:00.000Z",
});

type MutableNativeIAMState = {
  [Key in keyof NativeIAMState]: Array<NativeIAMState[Key][number]>;
};

export function grantFixtureRole(
  state: MutableNativeIAMState,
  principalId: string,
  options: {
    id: string;
    bindingId?: string;
    permissions: Partial<Record<ResourceKind, PermissionAction[]>>;
    resource?: ResourceRef;
  },
): void {
  grantRole(state, principalId, { ...options, namespaceId: undefined, resource: options.resource });
}

export async function fixture(options: ControllerOptions = {}) {
  const iamState: MutableNativeIAMState = principalIAMState(
    [administrator, deployOnly],
    "configuration-conformance",
  );
  grantFixtureRole(iamState, administrator, {
    id: "configuration-administrator-role",
    bindingId: "configuration-administrator-binding",
    permissions: {
      namespace: ["create", "read", "delete"],
      configuration: ["create", "read", "update", "delete"],
      agent: ["create", "read", "update", "deploy"],
      agent_revision: ["read"],
      installation: ["read"],
    },
  });
  grantFixtureRole(iamState, deployOnly, {
    id: "configuration-deploy-only-role",
    bindingId: "configuration-deploy-only-binding",
    permissions: { agent: ["deploy"] },
  });
  const iam = new NativeIAMDriver(
    { loadNativeIAMState: async () => iamState },
    { id: "configuration-occ-iam" },
  );
  const compute: ComputeDriver = {
    ...createDevelopmentComputeDriver(),
    id: "configuration-occ-compute",
    implementation: "configuration-conformance-compute",
  };
  const configurationDriver = createTestConfigurationDriver();
  const state = new InMemoryPlatformState();
  const controller = new OpenClawController(installation, { state, ...options });
  await controller.initializeSandboxNetworkPolicyCeiling(administrator);
  registerAndSelectDrivers(controller, [iam, compute, configurationDriver]);
  const namespace = await controller.createNamespace(administrator, {
    name: "Configuration conformance tenant",
  });
  const configuration = await controller.createConfiguration(administrator, {
    namespaceId: namespace.id,
    kind: "agent",
    values: {
      models: {
        providers: {
          openai: {
            baseUrl: "https://api.openai.com/v1",
            apiKey: { source: "store", provider: "teamstore", id: "OPENAI_API_KEY" },
          },
        },
      },
      secrets: {
        providers: { teamstore: { source: "store" } },
        defaults: { store: "teamstore" },
      },
      agents: { defaults: { sandbox: { scope: "agent" } } },
      plugins: { entries: { example: { enabled: true, regions: ["west"], retryCount: 2 } } },
    },
  });
  let agent = await controller.createAgent(administrator, {
    namespaceId: namespace.id,
    name: "Configuration conformance agent",
    configurationId: configuration.id,
  });
  await controller.transact((transaction) =>
    transaction.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );

  // The deterministic Compute fixture checks admission and never makes a provider call.
  function bindHarnessAuth(target: Readonly<Agent>) {
    return controller.updateAgent(administrator, {
      namespaceId: namespace.id,
      agentId: target.id,
      configurationId: target.configurationId,
      harnessAuth: { method: "runtime" },
    });
  }
  agent = await bindHarnessAuth(agent);
  return {
    agent,
    bindHarnessAuth,
    compute,
    configuration,
    configurationDriver,
    controller,
    iam,
    iamState,
    namespace,
    state,
    saveConfiguration: (values: OpenClawConfigurationDocument) =>
      controller.createConfiguration(administrator, {
        namespaceId: namespace.id,
        kind: "agent",
        values,
      }),
    replaceStoredValues: async (
      configuration: ConfigurationReference,
      values: OpenClawConfigurationDocument,
    ) => {
      const stored = configurationDriver.stored(configuration);
      assert.ok(stored);
      await configurationDriver.update({ ...stored, values });
    },
  };
}
