import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { resolveApprovedHarness } from "../../apps/controller/src/composition/production-harness.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import {
  ANY_EXECUTABLE,
  ConfigurationValidationError,
  type PluginDesiredState,
} from "../../packages/contracts/src/index.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { FakeSecretCoreV1Api } from "../helpers/kubernetes-secret-core.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "./sandbox-driver-installation-fixture.ts";

test(
  "a new TokenService PAT Source admits a Dedicated Codex Agent through the normal API",
  requiresPostgres,
  async (t) => {
    const fixture = await createPostgresAgentApp(t, {
      label: "codex-pat-source-api",
      authSecret: "codex-pat-source-api-fixture-secret-material",
      requestAudit: true,
      controllerOptions: {
        iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
        recordOperations: true,
      },
      appOptions: {
        provisionAuthAccount: (
          ...args: Parameters<ReturnType<typeof createPostgresAuthAccountProvisioner>>
        ) => provision(...args),
      },
    });
    const { controller, createApp, inject, principal, state } = fixture;
    const provision = createPostgresAuthAccountProvisioner({
      state,
      installationId: controller.installation.id,
    });
    await controller.applyIAMConfiguration();
    const createdNamespace = await inject("POST", "/namespaces", {
      name: `PAT API ${randomUUID()}`,
    });
    assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
    const namespaceId: string = createdNamespace.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    // Exercise the selected native Drivers with controlled OpenShell transport.
    const installation = {
      ...buildSandboxInstallation(),
      runtime: { nativeWorkerSupport: "custom-image" },
    };
    Object.assign(installation.drivers, {
      plugin: [{ id: "codex-plugin", configuration: { catalogSource: "openai-curated" } }],
    });
    const sandboxPolicy = installation.drivers.sandbox.configuration.policy;
    const artifactRule = {
      name: "codex-plugin-artifacts",
      binaries: OPEN_SHELL_CODEX_BINARIES.map((path) => ({ path })),
      endpoints: [
        {
          host: "sdmntprsouthcentralus.oaiusercontent.com",
          ports: [443],
          protocol: "rest",
          enforcement: "enforce",
          access: "read_only",
        },
      ],
    };
    Object.assign(sandboxPolicy, {
      networkPolicies: [...sandboxPolicy.networkPolicies, artifactRule],
      codexArtifactRuleNames: [artifactRule.name],
    });
    const core = new FakeSecretCoreV1Api();
    const placed = core.addNamespace(namespaceId);
    Object.assign(core.namespaces.get(placed)!, { apiVersion: "v1", kind: "Namespace" });
    const runtime = await loadSelectedOpenShellAgentInstallation(t, {
      installation,
      computeId: controller.selectedDriver("compute").id,
      tokenServiceId: "occ",
      core,
      gatewayClient: workspaceGatewayClient(),
    });
    assert.ok(runtime.credentialDeliveryRegistration);
    assert.equal(Object.hasOwn(runtime.installation.drivers, "credential_gateway"), false);
    const native = new OpenClawController(controller.installation, {
      state,
      ...installationControllerOptions(runtime.installation),
      credentialSourceDelivery: credentialSourceDeliveryBinding(runtime),
      namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
      // The preset approves the model and account requests without a ceiling entry.
      sandboxNetworkPolicyCeiling: [],
      iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
      backends: runtime.installation.backend,
      recordOperations: true,
    });
    for (const capability of ["iam", "configuration", "secret"] as const) {
      const selected = controller.selectedDriver(capability);
      native.registerDriver(selected);
      native.selectDriver(capability, selected.id);
    }
    native.registerDriver(runtime.computeDriver);
    native.selectDriver("compute", runtime.computeDriver.id);
    const selectedSecret = controller.selectedDriver("secret");
    const store = selectedSecret.privateSecrets;
    assert.ok(store);
    const storeIdentity = randomUUID();
    const instanceId = await native.activateTokenServiceInstance("occ", storeIdentity);
    await store.create(
      {
        installationId: native.installation.id,
        id: `token-service-store-identity:${selectedSecret.id}`,
      },
      storeIdentity,
    );
    const tokenService = new OCCTokenServiceDriver(
      "occ",
      native.installation.id,
      store,
      instanceId,
      state,
    );
    native.registerDriver(tokenService);
    native.selectDriver("token_service", tokenService.id);
    installSelectedSandboxDrivers(native, runtime);
    assert.ok(runtime.pluginDrivers);
    native.installPluginDrivers(runtime.pluginDrivers);
    const app = createApp(native);
    const request = (method: string, path: string, body?: object) =>
      inject(method, path, body, app);
    const oldEnrollment = await request("POST", `${base}/credential-sources`, {
      name: "Retired Gateway enrollment",
      type: "codex-pat",
      secrets: {},
    });
    assert.equal(oldEnrollment.statusCode, 400, oldEnrollment.body);
    assert.equal(oldEnrollment.json().error.code, "INVALID_REQUEST");

    const pat = "at-codex-pat-integration";
    const enrolled = await request("POST", `${base}/credential-sources`, {
      name: "Codex PAT",
      type: "static",
      config: { provider_preset: "codex-pat" },
      secret: pat,
    });
    assert.equal(enrolled.statusCode, 201, enrolled.body);
    assert.equal(enrolled.body.includes(pat), false);
    const sourceId: string = enrolled.json().data.id;
    const read = await request("GET", `${base}/credential-sources/${sourceId}`);
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().data.id, sourceId);
    assert.equal(read.body.includes(pat), false);
    const listed = await request("GET", `${base}/credential-sources`);
    assert.equal(listed.statusCode, 200, listed.body);
    assert.deepEqual(
      listed.json().data.map((source: { id: string }) => source.id),
      [sourceId],
    );

    const resolved = await tokenService.resolveCredential(
      {
        sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
        tokenServiceInstanceId: instanceId,
      },
      AbortSignal.timeout(5_000),
    );
    assert.equal(resolved.credential, pat);
    const configuration = await request("POST", `${base}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-5.1"),
    });
    assert.equal(configuration.statusCode, 201, configuration.body);
    const configurationId: string = configuration.json().data.id;
    async function saveAgent(name: string, plugins?: PluginDesiredState, modelSourceId = sourceId) {
      const created = await request("POST", `${base}/agents`, {
        name,
        executionMode: "dedicated",
        configurationId,
        harnessAuth: { method: "credential_source", sourceId: modelSourceId },
        credentialSources: [{ sourceId: modelSourceId }],
        ...(plugins && { plugins }),
      });
      assert.equal(created.statusCode, 201, created.body);
      return created.json().data.id as string;
    }

    async function deploySavedAgent(agentId: string) {
      const deployed = await request("POST", `${base}/agents/${agentId}/deploy`);
      assert.equal(deployed.statusCode, 202, deployed.body);
      const revision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, agentId, deployed.json().data.id),
      );
      assert.ok(revision?.credentialDeployment);
      return revision;
    }

    async function deployAgent(
      name: string,
      plugins?: PluginDesiredState,
      modelSourceId = sourceId,
    ) {
      return await deploySavedAgent(await saveAgent(name, plugins, modelSourceId));
    }

    // The real Codex PAT preset uses chatgpt.com:443. A short partial wildcard on
    // that port is refused before deploy, and the same Agent deploys once the default
    // covers only an unrelated port.
    const patAgent = await saveAgent("PAT Agent");
    const installedDefaults: unknown[] = Reflect.get(native.selectedDriver("sandbox"), "options")
      .policy.networkPolicies;
    const codexDefault = {
      name: "codex-model-default",
      binaries: [{ path: "/usr/bin/python3" }],
      endpoints: [{ host: "chat*.com", ports: [443] }],
    };
    installedDefaults.push(codexDefault);
    let revision: Awaited<ReturnType<typeof deploySavedAgent>>;
    try {
      const refused = await request("POST", `${base}/agents/${patAgent}/deploy`);
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(
        refused.json().error.message,
        "An Installation default network rule covers the model credential host. Name the host exactly and list its ports, or remove the rule.",
        refused.body,
      );
      codexDefault.endpoints[0]!.ports = [8443];
      revision = await deploySavedAgent(patAgent);
    } finally {
      installedDefaults.pop();
    }

    // A model-only Agent sharing this PAT must receive only the fixed model requests.
    assert.ok(revision.sandboxPolicy);
    assert.equal(Object.hasOwn(revision.sandboxPolicy.defaults, artifactRule.name), false);
    const [binding] = revision.credentialDeployment?.bindings ?? [];
    assert.equal(binding?.sourceRef.id, sourceId);
    assert.equal(revision?.credentialSources?.[0]?.tokenServiceInstanceId, instanceId);
    assert.equal(binding?.consumer.kind, "model");
    assert.equal(binding?.projection.environment, "CODEX_ACCESS_TOKEN");
    const policy = revision?.credentialDeployment;
    const [injection] = policy?.injectionPolicies ?? [];
    assert.equal(injection?.bindingRef, binding?.bindingRef);
    assert.ok(injection);
    assert.ok(policy);
    const modelRequests = policy.networkAccessPolicy.allowed;
    assert.deepEqual(
      injection.allowedRequests,
      modelRequests.map((request) => ({ ...request, presentation: { header: "authorization" } })),
    );
    const requests = injection.allowedRequests.map(({ binary, host, ports, requestPolicy }) => {
      // Every process in the Sandbox may use the model routes.
      assert.equal(binary, ANY_EXECUTABLE);
      assert.deepEqual(ports, [{ from: 443, to: 443 }]);
      assert.ok(requestPolicy?.type === "http");
      return `${requestPolicy.method} ${host}${requestPolicy.path}`;
    });
    assert.deepEqual(requests.toSorted(), [
      "GET auth.openai.com/api/accounts/v1/user-auth-credential/whoami",
      "GET chatgpt.com/backend-api/codex/models",
      "GET chatgpt.com/backend-api/wham/accounts/check",
      "GET chatgpt.com/backend-api/wham/config/bundle",
      "GET chatgpt.com/backend-api/wham/settings/user",
      "GET chatgpt.com/backend-api/wham/usage",
      "POST chatgpt.com/backend-api/codex/responses",
    ]);
    assert.doesNotMatch(JSON.stringify(revision), new RegExp(pat));

    const linear = "codex-plugin:linear@openai-curated-remote";
    const linked = await deployAgent("Hosted plugin Agent", {
      [linear]: { enabled: true },
      "codex-plugin:slack@openai-curated-remote": { enabled: false },
    });
    // The model routes name no Codex executable, so the credential-free artifact rule keeps
    // both declared architectures.
    assert.deepEqual(linked.sandboxPolicy?.defaults[artifactRule.name], {
      name: artifactRule.name,
      binaries: artifactRule.binaries,
      endpoints: [
        {
          host: artifactRule.endpoints[0]!.host,
          ports: [443],
          protocol: "rest",
          enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
          access: "NETWORK_ACCESS_PRESET_READ_ONLY",
        },
      ],
    });
    const linkedPolicy = linked.credentialDeployment;
    assert.ok(linkedPolicy);
    // The Plugin uses the same admitted model PAT projection.
    assert.deepEqual(linkedPolicy.bindings, [binding]);
    assert.equal(linkedPolicy.injectionPolicies.length, 1);
    const [linkedInjection] = linkedPolicy.injectionPolicies;
    assert.ok(linkedInjection);
    assert.equal(linkedInjection.bindingRef, injection.bindingRef);
    const remoteId = "plugin_asdk_app_69a089a326dc8191b32a3f2553f5be2c";
    const hostedRequests = [
      ["GET", "/backend-api/ps/plugins/search"],
      ["GET", "/backend-api/ps/plugins/installed"],
      ["GET", `/backend-api/ps/plugins/${remoteId}`],
      ["POST", `/backend-api/ps/plugins/${remoteId}/install`],
      // Mixed selections read disabled Slack to detect conflicting app ownership. Only Linear can install.
      ["GET", "/backend-api/ps/plugins/plugin_asdk_app_69a1d78e929881919bba0dbda1f6436d"],
      ["POST", "/backend-api/ps/apps/batch"],
      ["POST", "/backend-api/ps/mcp"],
    ].map(([method, path]) => ({
      binary: ANY_EXECUTABLE,
      host: "chatgpt.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method, path },
    }));
    // Exact set equality excludes other plugin IDs and PAT delivery to package hosts.
    const approvedRequests = [...modelRequests, ...hostedRequests];
    assert.deepEqual(new Set(linkedPolicy.networkAccessPolicy.allowed), new Set(approvedRequests));
    assert.deepEqual(
      new Set(linkedInjection.allowedRequests),
      new Set(
        approvedRequests.map((request) => ({
          ...request,
          presentation: { header: "authorization" },
        })),
      ),
    );

    const disabled = await deployAgent("Disabled plugin Agent", {
      [linear]: { enabled: false },
    });
    assert.deepEqual(disabled.credentialDeployment, revision.credentialDeployment);
    assert.deepEqual(disabled.sandboxPolicy?.defaults, revision.sandboxPolicy.defaults);

    // A model-only Agent excludes plugin packages even when its model uses an API key.
    const apiKey = await request("POST", `${base}/credential-sources`, {
      name: "Model API key",
      type: "static",
      config: { provider_preset: "openai" },
      secret: randomUUID(),
    });
    assert.equal(apiKey.statusCode, 201, apiKey.body);
    const modelOnly = await deployAgent("API key Agent", undefined, apiKey.json().data.id);
    assert.deepEqual(modelOnly.sandboxPolicy?.defaults, revision.sandboxPolicy.defaults);

    // Hosted Codex PAT deployments must still qualify declared artifact rules and refuse a
    // misconfigured Installation rule that grants read_write access.
    const writableInstallation = {
      ...buildSandboxInstallation(),
      runtime: { nativeWorkerSupport: "custom-image" },
    };
    Object.assign(writableInstallation.drivers, {
      plugin: [{ id: "codex-plugin", configuration: { catalogSource: "openai-curated" } }],
    });
    const writableSandboxPolicy = writableInstallation.drivers.sandbox.configuration.policy;
    const writableArtifactRule = {
      ...artifactRule,
      endpoints: [{ ...artifactRule.endpoints[0]!, access: "read_write" }],
    };
    Object.assign(writableSandboxPolicy, {
      networkPolicies: [...writableSandboxPolicy.networkPolicies, writableArtifactRule],
      codexArtifactRuleNames: [writableArtifactRule.name],
    });
    const writableRuntime = await loadSelectedOpenShellAgentInstallation(t, {
      installation: writableInstallation,
      computeId: controller.selectedDriver("compute").id,
      tokenServiceId: "occ",
      core,
      gatewayClient: workspaceGatewayClient(),
    });
    const writableNative = new OpenClawController(controller.installation, {
      state,
      ...installationControllerOptions(writableRuntime.installation),
      credentialSourceDelivery: credentialSourceDeliveryBinding(writableRuntime),
      namespaceLifecycleBindings: writableRuntime.namespaceLifecycleBindings,
      sandboxNetworkPolicyCeiling: [],
      iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
      backends: writableRuntime.installation.backend,
      recordOperations: true,
    });
    for (const capability of ["iam", "configuration", "secret"] as const) {
      const selected = controller.selectedDriver(capability);
      writableNative.registerDriver(selected);
      writableNative.selectDriver(capability, selected.id);
    }
    writableNative.registerDriver(writableRuntime.computeDriver);
    writableNative.selectDriver("compute", writableRuntime.computeDriver.id);
    assert.equal(
      await writableNative.activateTokenServiceInstance("occ", storeIdentity),
      instanceId,
    );
    writableNative.registerDriver(tokenService);
    writableNative.selectDriver("token_service", tokenService.id);
    installSelectedSandboxDrivers(writableNative, writableRuntime);
    assert.ok(writableRuntime.pluginDrivers);
    writableNative.installPluginDrivers(writableRuntime.pluginDrivers);
    const writableApp = createApp(writableNative);
    const writableAgent = await inject(
      "POST",
      `${base}/agents`,
      {
        name: "Hosted plugin writable artifact Agent",
        executionMode: "dedicated",
        configurationId,
        harnessAuth: { method: "credential_source", sourceId },
        credentialSources: [{ sourceId }],
        plugins: { [linear]: { enabled: true } },
      },
      writableApp,
    );
    assert.equal(writableAgent.statusCode, 201, writableAgent.body);
    const writableAgentId: string = writableAgent.json().data.id;
    await assert.rejects(
      writableNative.deployAgent(
        principal.id,
        { namespaceId, agentId: writableAgentId },
        resolveApprovedHarness,
      ),
      (error: unknown) =>
        error instanceof ConfigurationValidationError &&
        error.error.details[0]?.path === "/policy/codexArtifactRuleNames",
    );
    const refusedDeploy = await inject(
      "POST",
      `${base}/agents/${writableAgentId}/deploy`,
      undefined,
      writableApp,
    );
    assert.equal(refusedDeploy.statusCode, 500, refusedDeploy.body);
    assert.equal(refusedDeploy.json().error.code, "INTERNAL_ERROR");
    assert.deepEqual(
      await state.read((view) => view.revisions.listRevisions(namespaceId, writableAgentId)),
      [],
    );
  },
);
