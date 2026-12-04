import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import type { PluginDesiredState } from "../../packages/contracts/src/index.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { FakeSecretCoreV1Api } from "../helpers/kubernetes-secret-core.ts";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { openShellProviderStoreClient } from "./sandbox-driver-credential-fixture.ts";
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
    const providerClient = openShellProviderStoreClient();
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
      gatewayClient: completeOpenShellGatewayClient(providerClient),
    });
    assert.ok(runtime.credentialDeliveryRegistration);
    assert.equal(Object.hasOwn(runtime.installation.drivers, "credential_gateway"), false);
    const grants = ["auth.openai.com", "chatgpt.com", "api.openai.com"].map((host, index) => ({
      id: `codex-pat-${index}`,
      binary: OPEN_SHELL_CODEX_BINARIES[0],
      host,
      ports: [{ from: 443, to: 443 }],
    }));
    const native = new OpenClawController(controller.installation, {
      state,
      ...installationControllerOptions(runtime.installation),
      credentialSourceDelivery: credentialSourceDeliveryBinding(runtime),
      namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
      sandboxNetworkPolicyCeiling: grants,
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
    // Bootstrap saved an empty ceiling. Only an authorized owner update can
    // delegate these routes; a later controller's startup seed preserves saved state.
    const ceiling = await native.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    await native.updateInstallationSandboxNetworkPolicyCeiling(
      principal.id,
      ceiling.version,
      grants,
    );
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
    assert.match(oldEnrollment.body, /through TokenService/);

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
    async function deployAgent(
      name: string,
      plugins?: PluginDesiredState,
      modelSourceId = sourceId,
    ) {
      const created = await request("POST", `${base}/agents`, {
        name,
        executionMode: "dedicated",
        configurationId,
        harnessAuth: { method: "credential_source", sourceId: modelSourceId },
        credentialSources: [{ sourceId: modelSourceId }],
        ...(plugins && { plugins }),
      });
      assert.equal(created.statusCode, 201, created.body);
      const agentId: string = created.json().data.id;
      const deployed = await request("POST", `${base}/agents/${agentId}/deploy`);
      assert.equal(deployed.statusCode, 202, deployed.body);
      const revision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, agentId, deployed.json().data.id),
      );
      assert.ok(revision?.credentialDeployment);
      return revision;
    }

    // A model-only Agent sharing this PAT must receive only the fixed model requests.
    const revision = await deployAgent("PAT Agent");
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
      assert.equal(binary, OPEN_SHELL_CODEX_BINARIES[0]);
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
    // The Installation permits both architectures. This revision admits exactly one consumer.
    assert.deepEqual(linked.sandboxPolicy?.defaults[artifactRule.name], {
      name: artifactRule.name,
      binaries: [{ path: OPEN_SHELL_CODEX_BINARIES[0] }],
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
      binary: OPEN_SHELL_CODEX_BINARIES[0],
      host: "chatgpt.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method, path },
    }));
    // Exact set equality excludes other plugin IDs, alternate executables, and PAT delivery to package hosts.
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
  },
);
