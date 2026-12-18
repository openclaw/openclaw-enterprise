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
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import {
  ANY_EXECUTABLE,
  ConfigurationValidationError,
  type AgentRevision,
  type PluginDesiredState,
} from "../../packages/contracts/src/index.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import {
  controlDeviceIssuer,
  DEVICE_ACCOUNT_ID,
  DEVICE_OAUTH_ACCESS_TOKEN,
  DEVICE_OAUTH_REFRESH_TOKEN,
} from "../helpers/device-token-service.ts";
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
  "Dedicated Codex admits selected hosted plugin requests on the PAT or device login model binding",
  requiresPostgres,
  async (t) => {
    const clock = createControlledClock();
    const authSecret = "codex-pat-source-api-fixture-secret-material";
    const fixture = await createPostgresAgentApp(t, {
      label: "codex-pat-source-api",
      authSecret,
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
      name: `Codex API ${randomUUID()}`,
    });
    assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
    const namespaceId: string = createdNamespace.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    const core = new FakeSecretCoreV1Api();
    const placed = core.addNamespace(namespaceId);
    Object.assign(core.namespaces.get(placed)!, { apiVersion: "v1", kind: "Namespace" });
    const artifactName = "codex-plugin-artifacts";
    const artifactHost = "sdmntprsouthcentralus.oaiusercontent.com";
    const binaries = OPEN_SHELL_CODEX_BINARIES.map((path) => ({ path }));

    // Reuse the same Installation and Sources to check both read-only and writable package rules.
    async function loadController(access: "read_only" | "read_write") {
      const installation = {
        ...buildSandboxInstallation(),
        runtime: { nativeWorkerSupport: "custom-image" },
      };
      Object.assign(installation.drivers, {
        plugin: [{ id: "codex-plugin", configuration: {} }],
      });
      const sandboxPolicy = installation.drivers.sandbox.configuration.policy;
      const artifactRule = {
        name: artifactName,
        binaries,
        endpoints: [
          { host: artifactHost, ports: [443], protocol: "rest", enforcement: "enforce", access },
        ],
      };
      Object.assign(sandboxPolicy, {
        networkPolicies: [...sandboxPolicy.networkPolicies, artifactRule],
        codexArtifactRuleNames: [artifactRule.name],
      });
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
        ...installationControllerOptions(runtime),
        now: () => new Date(clock.wallNow()),
        authenticationStateEncryptionSecret: authSecret,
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
      await installTokenServiceDriver(native, { ...runtime, secretDriver: selectedSecret }, state);
      installSelectedSandboxDrivers(native, runtime);
      assert.ok(runtime.pluginDrivers);
      native.installPluginDrivers(runtime.pluginDrivers);
      return native;
    }

    const native = await loadController("read_only");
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

    const instanceId = native.currentTokenServiceInstanceId();
    const resolved = await native.selectedDriver("token_service").resolveCredential(
      {
        sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
        tokenServiceInstanceId: instanceId,
      },
      AbortSignal.timeout(5_000),
    );
    assert.equal(resolved.credential, pat);

    // Exercise device login and Source creation through the API with a controlled issuer.
    controlDeviceIssuer(t);
    const loginPath = `${base}/agents/device-authorizations`;
    const started = await request("POST", loginPath, { harnessId: "codex" });
    assert.equal(started.statusCode, 200, started.body);
    const { session, intervalSeconds } = started.json().data;
    await clock.advance(intervalSeconds * 1000);
    const completed = await request("POST", `${loginPath}/${session.id}/poll`, {});
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(completed.json().data.status, "ready");
    const oauthId: string = completed.json().data.source.id;

    const configuration = await request("POST", `${base}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-5.1"),
    });
    assert.equal(configuration.statusCode, 201, configuration.body);
    const configurationId: string = configuration.json().data.id;
    async function deployAgent(name: string, modelSourceId: string, plugins?: PluginDesiredState) {
      const created = await request("POST", `${base}/agents`, {
        name,
        executionMode: "dedicated",
        configurationId,
        harnessAuth: { method: "credential_source", sourceId: modelSourceId },
        credentialSources: [{ sourceId: modelSourceId }],
        ...(plugins && { plugins }),
      });
      assert.equal(created.statusCode, 201, created.body);
      return admitRevision(created.json().data.id);
    }

    async function admitRevision(agentId: string) {
      const deployed = await request("POST", `${base}/agents/${agentId}/deploy`);
      assert.equal(deployed.statusCode, 202, deployed.body);
      const revision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, agentId, deployed.json().data.id),
      );
      assert.ok(revision?.credentialDeployment);
      return revision;
    }

    // Only the hosted service knows these IDs. Admission must use the bound account to
    // discover them before it can issue the exact detail and install permissions.
    const remoteId = `plugin_${randomUUID()}`;
    const disabledId = `plugin_${randomUUID()}`;
    function entry(name: string, id = `plugin_${randomUUID()}`) {
      return {
        name,
        id,
        scope: "GLOBAL",
        status: "ENABLED",
        installation_policy: "AVAILABLE",
        release: { interface: {}, app_ids: [`app_${name}`], skills: [] },
      };
    }
    // Two unrelated entries share a public selection ID but have different remote IDs.
    const unrelated = [entry("other"), entry("other")];
    let duplicate: "same" | "later" | undefined;
    const discovery = new Set<string>();
    t.mock.method(
      globalThis,
      "fetch",
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const headers = new Headers(init?.headers);
        const usingPat = headers.get("authorization") === `Bearer ${pat}`;
        discovery.add(usingPat ? "PAT" : "OAuth");
        if (url.href === "https://auth.openai.com/api/accounts/v1/user-auth-credential/whoami") {
          assert.ok(usingPat);
          return Response.json({
            chatgpt_account_id: "pat-account",
            chatgpt_account_is_fedramp: false,
          });
        }
        assert.equal(
          headers.get("authorization"),
          `Bearer ${usingPat ? pat : DEVICE_OAUTH_ACCESS_TOKEN}`,
        );
        assert.equal(
          headers.get("ChatGPT-Account-ID"),
          usingPat ? "pat-account" : DEVICE_ACCOUNT_ID,
        );
        assert.equal(url.origin, "https://chatgpt.com");
        assert.equal(url.searchParams.get("scope"), "GLOBAL");
        const name = url.searchParams.get("q");
        assert.ok(name === "reports" || name === "slack" || name === null);
        assert.equal(
          url.pathname,
          name ? "/backend-api/ps/plugins/search" : "/backend-api/ps/plugins/list",
        );
        if (url.searchParams.get("pageToken") === "next") {
          return Response.json({
            plugins: [entry("reports")],
            pagination: { next_page_token: null },
          });
        }
        const plugins =
          name === "slack" ? [entry(name, disabledId)] : [entry("reports", remoteId), ...unrelated];
        if (name === "reports" && duplicate === "same") {
          plugins.push(entry("reports"));
        }
        return Response.json({
          plugins,
          pagination: {
            next_page_token: name === "reports" && duplicate === "later" ? "next" : null,
          },
        });
      },
    );

    const reports = "codex-plugin:reports@openai-curated-remote";
    const selections = {
      [reports]: { enabled: true },
      "codex-plugin:slack@openai-curated-remote": { enabled: false },
    };
    const hostedRequests = [
      "GET chatgpt.com/backend-api/ps/plugins/search",
      "GET chatgpt.com/backend-api/ps/plugins/installed",
      `GET chatgpt.com/backend-api/ps/plugins/${remoteId}`,
      `POST chatgpt.com/backend-api/ps/plugins/${remoteId}/install`,
      // Codex reads disabled Slack to detect conflicting app ownership. Only Reports can install.
      `GET chatgpt.com/backend-api/ps/plugins/${disabledId}`,
      "POST chatgpt.com/backend-api/ps/apps/batch",
      "POST chatgpt.com/backend-api/ps/mcp",
    ];
    const accountRequests = [
      "GET chatgpt.com/backend-api/wham/accounts/check",
      "GET chatgpt.com/backend-api/wham/config/bundle",
      "POST chatgpt.com/backend-api/codex/responses",
    ];
    const patRequests = [
      ...accountRequests,
      "GET auth.openai.com/api/accounts/v1/user-auth-credential/whoami",
      "GET chatgpt.com/backend-api/codex/models",
      "GET chatgpt.com/backend-api/wham/settings/user",
      "GET chatgpt.com/backend-api/wham/usage",
    ];

    // Match both policies against the exact requests. Package hosts must never receive credentials.
    function assertModelRequests(revision: AgentRevision, id: string, expected: readonly string[]) {
      assert.equal(revision.credentialSources?.[0]?.tokenServiceInstanceId, instanceId);
      const policy = revision.credentialDeployment;
      assert.ok(policy);
      assert.equal(policy.bindings.length, 1);
      const [binding] = policy.bindings;
      assert.ok(binding);
      assert.equal(binding.sourceRef.id, id);
      assert.equal(binding.consumer.kind, "model");
      assert.equal(binding.projection.environment, "CODEX_ACCESS_TOKEN");
      const requests = policy.networkAccessPolicy.allowed;
      const routes = requests.map(({ binary, host, ports, requestPolicy }) => {
        assert.equal(binary, ANY_EXECUTABLE);
        assert.deepEqual(ports, [{ from: 443, to: 443 }]);
        assert.ok(requestPolicy?.type === "http");
        return `${requestPolicy.method} ${host}${requestPolicy.path}`;
      });
      assert.deepEqual(routes.toSorted(), expected.toSorted());
      const injection = binding.injectionPolicy;
      assert.deepEqual(
        new Set(injection.allowedRequests),
        new Set(
          requests.map((request) => ({ ...request, presentation: { header: "authorization" } })),
        ),
      );
      const saved = JSON.stringify(revision);
      for (const value of [pat, DEVICE_OAUTH_ACCESS_TOKEN, DEVICE_OAUTH_REFRESH_TOKEN]) {
        assert.equal(saved.includes(value), false);
      }
    }

    const logins = [
      { login: "PAT", id: sourceId, expectedBase: patRequests },
      { login: "OAuth", id: oauthId, expectedBase: accountRequests },
    ];
    for (const { login, id, expectedBase } of logins) {
      const revision = await deployAgent(`${login} model only`, id);
      assertModelRequests(revision, id, expectedBase);
      assert.ok(revision.sandboxPolicy);
      assert.equal(Object.hasOwn(revision.sandboxPolicy.defaults, artifactName), false);

      assert.equal(discovery.size, 0);
      const linked = await deployAgent(`${login} hosted plugin`, id, selections);
      assert.deepEqual([...discovery], [login]);
      discovery.clear();
      assertModelRequests(linked, id, [...expectedBase, ...hostedRequests]);
      // Hosted tools extend the approved requests, not the model identity or its projection.
      const { injectionPolicy: _base, ...originalBinding } =
        revision.credentialDeployment!.bindings[0]!;
      const { injectionPolicy: _hosted, ...linkedBinding } =
        linked.credentialDeployment!.bindings[0]!;
      assert.deepEqual(linkedBinding, originalBinding);
      assert.deepEqual(linked.sandboxPolicy?.defaults[artifactName], {
        name: artifactName,
        binaries,
        endpoints: [
          {
            host: artifactHost,
            ports: [443],
            protocol: "rest",
            enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
            access: "NETWORK_ACCESS_PRESET_READ_ONLY",
          },
        ],
      });

      // A user must never choose from an ambiguous page, even when the saved selection is unique.
      const path = `${base}/agents/${linked.agentId}`;
      for (const query of [{}, { q: "reports" }]) {
        const catalog = await request("POST", `${path}/plugins`, query);
        assert.equal(catalog.statusCode, 503, catalog.body);
        assert.equal(catalog.json().error.code, "PLUGIN_DISCOVERY_INVALID_RESPONSE");
        assert.equal(catalog.json().data, undefined);
        assert.equal(catalog.body.includes(remoteId), false);
      }

      // A second match for the saved selection must never grant either remote ID.
      for (const page of ["same", "later"] as const) {
        duplicate = page;
        const rejected = await request("POST", `${path}/deploy`);
        assert.equal(rejected.statusCode, 400, rejected.body);
        assert.equal(rejected.json().error.code, "INVALID_REQUEST");
      }
      duplicate = undefined;
      const revisions = await state.read((view) =>
        view.revisions.listRevisions(namespaceId, linked.agentId),
      );
      assert.deepEqual(
        revisions.map(({ id }) => id),
        [linked.id],
      );
      discovery.clear();

      // No Worker has activated this revision. Disable the last plugin on the same Agent
      // and check that the next admission drops both hosted access and package downloads.
      const changed = await request("PATCH", `${base}/agents/${linked.agentId}`, {
        configurationId,
        plugins: { [reports]: { enabled: false } },
      });
      assert.equal(changed.statusCode, 200, changed.body);
      const disabled = await admitRevision(linked.agentId);
      assert.deepEqual(disabled.credentialDeployment, revision.credentialDeployment);
      assert.deepEqual(disabled.sandboxPolicy?.defaults, revision.sandboxPolicy.defaults);
    }

    // Selecting a plugin cannot turn an API key into a ChatGPT account credential.
    const apiKey = await request("POST", `${base}/credential-sources`, {
      name: "Model API key",
      type: "static",
      config: { provider_preset: "openai" },
      secret: randomUUID(),
    });
    assert.equal(apiKey.statusCode, 201, apiKey.body);
    const apiKeyId: string = apiKey.json().data.id;
    const modelOnly = await deployAgent("API key Agent", apiKeyId);
    assert.ok(modelOnly.sandboxPolicy);
    assert.equal(Object.hasOwn(modelOnly.sandboxPolicy.defaults, artifactName), false);
    const apiKeyWithPlugins = await deployAgent("API key with plugins", apiKeyId, selections);
    assert.deepEqual(apiKeyWithPlugins.credentialDeployment, modelOnly.credentialDeployment);
    assert.equal(discovery.size, 0);

    // Keeping the default rules without qualifying them would silently allow writable downloads.
    const writableNative = await loadController("read_write");
    const writableApp = createApp(writableNative);
    for (const { login, id } of logins) {
      const writableAgent = await inject(
        "POST",
        `${base}/agents`,
        {
          name: `${login} writable artifact Agent`,
          executionMode: "dedicated",
          configurationId,
          harnessAuth: { method: "credential_source", sourceId: id },
          credentialSources: [{ sourceId: id }],
          plugins: { [reports]: { enabled: true } },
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
      assert.equal(refusedDeploy.statusCode, 400, refusedDeploy.body);
      assert.equal(refusedDeploy.json().error.code, "INVALID_REQUEST");
      assert.equal(refusedDeploy.json().error.details[0]?.path, "/policy/codexArtifactRuleNames");
      assert.deepEqual(
        await state.read((view) => view.revisions.listRevisions(namespaceId, writableAgentId)),
        [],
      );
    }
  },
);
