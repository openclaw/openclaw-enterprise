import { ManagedOpenShellSandbox } from "../../apps/controller/src/drivers/sandbox/openshell/managed.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenShellGateway } from "../../apps/controller/src/backends/openshell/backend.ts";
import type {
  AgentRevision,
  OpenClawConfigurationValue,
} from "../../packages/contracts/src/index.ts";
import { buildSandboxInstallation } from "./sandbox-driver-startup-installation-fixture.ts";
import { providerEndpointFixture } from "../fixtures/kubernetes-provider-endpoint.mjs";

const harness: AgentRevision["harness"] = {
  id: "codex",
  version: "1.0.0",
  mode: "dedicated",
  overrides: {},
  configuration: {},
};

function openShellDriver() {
  const installation = buildSandboxInstallation();
  const [backend] = installation.backend;
  assert.ok(backend);
  return new ManagedOpenShellSandbox(installation.drivers.sandbox.configuration, {
    id: "openshell-sandbox",
    implementation: "openshell",
    backend: {
      id: backend.id,
      drivers: backend.drivers,
      client: new OpenShellGateway(backend.configuration),
    },
  });
}

function codexPlugin(appServer: Readonly<Record<string, OpenClawConfigurationValue>>) {
  return {
    plugins: { allow: ["codex"], entries: { codex: { enabled: true, config: { appServer } } } },
  };
}

test("OpenShell pins the Codex sandbox and approval reviewer while preserving other app-server settings", () => {
  const driver = openShellDriver();
  for (const approvalsReviewer of [undefined, "auto_review", "guardian_subagent", "user"]) {
    const appServer = {
      mode: "guardian",
      approvalPolicy: "on-request",
      sandbox: "read-only",
      transport: "websocket",
      url: "${APP_SERVER_URL}",
      authToken: "${APP_SERVER_TOKEN}",
      ...(approvalsReviewer === undefined ? {} : { approvalsReviewer }),
    };
    const configuration = codexPlugin(appServer);
    const configured = driver.configureAgent(configuration, harness);
    const expectedAppServer = {
      mode: "guardian",
      approvalPolicy: "on-request",
      sandbox: "read-only",
      transport: "websocket",
      url: "${APP_SERVER_URL}",
      authToken: "${APP_SERVER_TOKEN}",
      approvalsReviewer: "user",
    };
    const expectedPlugins = {
      allow: ["codex"],
      entries: { codex: { enabled: true, config: { appServer: expectedAppServer } } },
    };
    assert.deepEqual(configured.plugins, expectedPlugins);
    assert.equal(configuration.plugins.entries.codex.config.appServer, appServer);
    assert.equal(appServer.sandbox, "read-only");
    // A disabled Codex plugin entry is enabled: the dedicated Codex Harness runs through it.
    configuration.plugins.entries.codex.enabled = false;
    assert.deepEqual(driver.configureAgent(configuration, harness).plugins, expectedPlugins);
    // Reapplying the configuration hook must preserve the pinned settings.
    assert.deepEqual(driver.configureAgent(configured, harness), configured);
  }
});

test("OpenShell drops the Codex network proxy so it cannot replace provider isolation", () => {
  const driver = openShellDriver();
  // The Standard Codex Preset's shape: an enabled proxy in the bridge wins over the
  // external policy and selects a restricted profile OpenShell cannot run.
  const networkProxy = {
    enabled: true,
    mode: "limited",
    allowLocalBinding: false,
    domains: { "registry.npmjs.org": "allow" },
  };
  for (const proxy of [networkProxy, { enabled: false }, { readOnlyPaths: ["/app"] }]) {
    const appServer = Object.freeze({
      mode: "guardian",
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      approvalsReviewer: "user",
      networkProxy: proxy,
    });
    const configured = driver.configureAgent(codexPlugin(appServer), harness);
    const expectedAppServer = {
      mode: "guardian",
      approvalPolicy: "on-request",
      sandbox: "read-only",
      approvalsReviewer: "user",
    };
    const expectedPlugins = {
      allow: ["codex"],
      entries: { codex: { enabled: true, config: { appServer: expectedAppServer } } },
    };
    assert.deepEqual(configured.plugins, expectedPlugins);
    // Reapplying the configuration hook must keep the proxy absent.
    assert.deepEqual(driver.configureAgent(configured, harness), configured);
  }
});

test("Kubernetes admits external Codex policy only from the Sandbox endpoint", async () => {
  for (const selected of [false, true]) {
    const fixture = providerEndpointFixture({
      harnessEndpoint: async () => ({
        url: "ws://tenant--sandbox.openshell.localhost:8080/",
        workspaceRoot: "/sandbox/enterprise",
        ...(selected ? { codexSandbox: "external" as const } : {}),
      }),
    });
    const configuration = fixture.revision.configuration;
    // Configuration authors cannot assert provider isolation through either environment map.
    for (const name of [
      "OPENCLAW_CODEX_PROVIDER_SANDBOX",
      " OPENCLAW_CODEX_PROVIDER_SANDBOX ",
      "openclaw_codex_provider_sandbox",
      "OPENCLAW_CODEX_PROVIDER_PERMISSION_PROFILE",
    ]) {
      for (const env of [{ [name]: "external" }, { vars: { [name]: "external" } }]) {
        assert.throws(
          () => fixture.driver.validateConfiguration({ ...configuration, env }),
          /Kubernetes Compute owns the provider Codex sandbox selection/,
        );
      }
    }
    // This is real Compute rendering over the existing simulated Kubernetes transport.
    // It proves endpoint translation, not provider or cluster enforcement.
    await fixture.prepare();
    fixture.setGatewayServing();
    fixture.setSetupAvailable(true);
    fixture.observePods([fixture.pod("ready")]);
    await fixture.prepare();
    const deployment = fixture.read("Deployment", fixture.gatewayName, fixture.gatewayNamespace);
    assert.ok(deployment);
    const env = deployment.spec.template.spec.containers[0].env;
    assert.deepEqual(
      env.filter(({ name }: { name: string }) => name === "OPENCLAW_CODEX_PROVIDER_SANDBOX"),
      selected ? [{ name: "OPENCLAW_CODEX_PROVIDER_SANDBOX", value: "external" }] : [],
    );
    assert.ok(
      fixture.provisions.every(({ requirements }) =>
        requirements.environment.every(
          ({ name }: { name: string }) => name !== "OPENCLAW_CODEX_PROVIDER_SANDBOX",
        ),
      ),
    );
  }
});
