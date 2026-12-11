import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import { createOpenShellBackend } from "../../apps/controller/src/backends/openshell/backend.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import {
  gatewayStartupSourceDelivery,
  installTokenServiceDriver,
} from "../../apps/controller/src/composition/token-service.ts";
import { oauthIssuerOperations } from "../../apps/controller/src/connections/oauth-issuer.ts";
import { OpenShellTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/openshell/driver.ts";
import type { ControllerAppOptions } from "../../apps/controller/src/index.ts";
import { OpenClawController, type ControllerOptions } from "../../packages/occ/src/index.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "./default-users-iam.ts";
import { createCredentialProxyInstallationConfiguration } from "./installation-driver-configuration.ts";
import { useInstallationSecretDriver } from "./kubernetes-secret-core.ts";
import type { startOpenShellGitHubIssuer } from "./openshell-github-app-issuer.ts";
import { createPostgresAgentApp } from "./postgres-agent-app.mjs";
import { databaseUrl } from "./postgres-database.mjs";
import { loadInstallationFile } from "./installation-file.ts";
import {
  createSourceWorkspace,
  openShellSourceBackend,
  operatorTls,
} from "./openshell-token-service.ts";

interface Options {
  publicOrigin?: string;
  oauthIssuer?: ControllerOptions["oauthIssuer"];
  mcp?: Pick<ControllerAppOptions, "discoverMcpAuthorization" | "managedMcpDiscoveryTransport">;
  now?: ControllerOptions["now"];
  operatorTls?: true;
  repeatableRead?: true;
  liveGitHub?: boolean;
  transportDatabaseUrl?: string;
}

async function prepareController(t: TestContext, options: Options) {
  assert.ok(databaseUrl, "Prepare an owned PostgreSQL database before running this test.");
  const database = new URL(databaseUrl);
  assert.ok(
    database.protocol === "postgresql:" &&
      database.hostname === "127.0.0.1" &&
      database.username === "occ_app" &&
      database.pathname.startsWith("/openclaw_ci_"),
    "Use an isolated loopback PostgreSQL database with the limited application role.",
  );
  const installation = createCredentialProxyInstallationConfiguration();
  if (options.liveGitHub) {
    // Dedicated Agent admission needs the installed Gateway routing and Sandbox pair.
    const compute = installation.drivers.compute.configuration;
    Reflect.deleteProperty(compute.network, "gatewayClients");
    Object.assign(compute, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
  }
  const openShell = openShellSourceBackend(
    installation.drivers.sandbox.id,
    options.operatorTls === true,
  );
  const startup = {
    occ: installation.occ,
    ...(options.liveGitHub && {
      repository: { id: "repos", configuration: { sessionDurationSeconds: 600 } },
      runtime: { nativeWorkerSupport: "custom-image" },
      sandboxNetworkPolicyCeiling: ["api.openai.com", "chatgpt.com", "auth.openai.com"].map(
        (host, index) => ({
          id: `model-${index}`,
          binary: OPEN_SHELL_CODEX_BINARIES[0],
          host,
          ports: [{ from: 443, to: 443 }],
        }),
      ),
    }),
    presets: { includeDefaults: false },
    drivers: {
      ...installation.drivers,
      token_service: { id: "openshell", configuration: {} },
    },
    backend: [
      ...(options.liveGitHub
        ? [{ id: "github", type: "github", drivers: { repo: "repos" }, configuration: {} }]
        : []),
      openShell,
    ],
  };
  const drivers = await loadInstallationFile(t, startup);
  assert.ok(drivers?.openShellTokenServiceBackend);
  const backend = drivers.openShellTokenServiceBackend;
  const proxy = drivers.credentialDeliveryRegistration?.require("credential_proxy");
  assert.ok(proxy);

  const authSecret = "openshell-token-service-test-session-secret";
  const { app, createApp, controller, inject, pool, principal, state } =
    await createPostgresAgentApp(t, {
      label: "openshell-token-service",
      transportDatabaseUrl: options.transportDatabaseUrl,
      ...(options.repeatableRead && {
        poolOptions: { options: "-c default_transaction_isolation=repeatable\\ read" },
      }),
      authSecret,
      requestAudit: true,
      repositoryAdmission: drivers.repositoryAdmission,
      controllerOptions: {
        ...(options.liveGitHub && {
          ...installationControllerOptions(drivers),
          backends: drivers.installation.backend,
          namespaceLifecycleBindings: drivers.namespaceLifecycleBindings,
          recordOperations: true,
        }),
        iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
        oauthIssuer: options.oauthIssuer ?? oauthIssuerOperations,
        credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
        gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(drivers),
        authenticationStateEncryptionSecret: authSecret,
        ...(options.now && { now: options.now }),
      },
      appOptions: {
        ...options.mcp,
        ...(options.publicOrigin && { publicOrigin: options.publicOrigin }),
        provisionAuthAccount: (
          ...args: Parameters<ReturnType<typeof createPostgresAuthAccountProvisioner>>
        ) => provision(...args),
      },
    });
  const provision = createPostgresAuthAccountProvisioner({
    state,
    installationId: controller.installation.id,
  });
  // Use the installed Compute Driver for placement. Only its Kubernetes transport is a fixture.
  const { core: occSecretStorage, driver: secretDriver } = useInstallationSecretDriver(controller);
  Object.assign(drivers.computeDriver, { apiClients: Promise.resolve({ core: occSecretStorage }) });
  controller.registerDriver(drivers.computeDriver);
  if (!options.liveGitHub) {
    controller.registerDriver(proxy);
    controller.selectDriver("credential_proxy", proxy.id);
  }
  return {
    startup,
    drivers: { ...drivers, secretDriver },
    connection: {
      app,
      authSecret,
      createApp,
      controller,
      inject,
      pool,
      principal,
      state,
      backend,
      proxy,
      occSecretStorage,
      computeId: drivers.computeDriver.id,
    },
  };
}

// A second controller can open the same store with its own operator identity.
export async function connectPostgresOpenShellTokenService(t: TestContext, options: Options) {
  const { drivers, connection } = await prepareController(t, options);
  await installTokenServiceDriver(connection.controller, drivers, connection.state);
  return connection;
}

export async function createPostgresOpenShellTokenService(
  t: TestContext,
  options: Options & { startGitHubIssuer?: typeof startOpenShellGitHubIssuer } = {},
) {
  const { drivers, startup, connection } = await prepareController(t, options);
  const { controller, inject, principal, backend, occSecretStorage, state } = connection;
  await controller.applyIAMConfiguration();
  const createdNamespace = await inject("POST", "/namespaces", {
    name: `OpenShell custody proof ${randomUUID()}`,
  });
  assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
  const namespaceId: string = createdNamespace.json().data.id;
  const workspace = occSecretStorage.addNamespace(namespaceId);
  await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
  const { client, workspaceId, retainedSources, retainedSecrets } = await createSourceWorkspace(
    t,
    backend.client,
    workspace,
    namespaceId,
  );
  if (options.liveGitHub) {
    // The fixture already owns this Workspace. Use the installed runtime for
    // Agent admission without asking its Namespace hooks to provision it again.
    controller.selectDriver("compute", drivers.computeDriver.id);
    installSelectedSandboxDrivers(controller, drivers);
  }

  // The GitHub issuer scopes its repository grants to the Namespace we just created.
  const github = await options.startGitHubIssuer?.(t, namespaceId);
  await installTokenServiceDriver(
    controller,
    {
      ...drivers,
      ...(github &&
        !options.liveGitHub && {
          repositoryRegistry: github.registry,
          installation: {
            ...drivers.installation,
            repositoryNetworkPolicyCeiling: github.repositoryNetworkPolicyCeiling,
          },
        }),
    },
    state,
    github ? { githubAppIssuerOptions: github.issuerOptions } : {},
  );
  const owner = controller.selectedDriver("token_service");
  assert.ok(owner instanceof OpenShellTokenServiceDriver);

  async function createDiscoveryWorker({ mountOperatorTls }: { mountOperatorTls: boolean }) {
    assert.ok(github);
    // Load fresh Gateway clients so the Worker cannot reuse the API's operator connection.
    const workerBackend = openShellSourceBackend(startup.drivers.sandbox.id, mountOperatorTls);
    const workerDrivers = await loadInstallationFile(t, {
      ...startup,
      backend: startup.backend.map((backend) =>
        backend.type === "openshell" ? workerBackend : backend,
      ),
    });
    const gateway = workerDrivers?.openShellTokenServiceBackend;
    assert.ok(workerDrivers && gateway);
    t.after(() => gateway.client.close());
    const worker = OpenClawController.forInstallation(
      controller.installation,
      { state, backends: workerDrivers.installation.backend },
      workerDrivers.repositoryAdmission,
    );
    await installTokenServiceDriver(
      worker,
      { ...workerDrivers, computeDriver: drivers.computeDriver },
      state,
      { role: "worker", githubAppIssuerOptions: github.issuerOptions },
    );
    return worker;
  }

  // Inspect native writes independently of the application's credentials and transport.
  const definition = drivers.installation.backend.find(({ type }) => type === "openshell");
  assert.ok(definition?.type === "openshell");
  const verification = createOpenShellBackend({
    ...definition,
    configuration: { ...definition.configuration, operatorTls: operatorTls() },
  });
  t.after(() => verification.client.close());
  const verifier = verification.client.credentialClientForNamespace(workspace);
  return {
    ...connection,
    namespaceId,
    workspace,
    workspaceId,
    retainedSources,
    retainedSecrets,
    client,
    verifier,
    owner,
    github,
    createDiscoveryWorker,
  };
}

export async function checkWorkspaceMembership(
  t: TestContext,
  {
    owner,
    client,
    backend,
    workspace,
  }: Awaited<ReturnType<typeof createPostgresOpenShellTokenService>>,
  instance: Parameters<OpenShellTokenServiceDriver["resolveNativeProvider"]>[0],
) {
  assert.ok(client instanceof GrpcOpenShellGatewayClient);
  await owner.resolveNativeProvider(instance, t.signal);
  const operator = backend.client.credentialClientForNamespace(workspace);
  const read = operator.getProviderCredential.bind(operator);
  let exclusive = false;
  const membership = t.mock.method(client, "hasNoWorkspaceMembers", async () => exclusive);
  const credential = t.mock.method(
    operator,
    "getProviderCredential",
    async (...args: Parameters<typeof read>) => {
      const result = await read(...args);
      exclusive = false;
      return result;
    },
  );
  try {
    // Stop new delivery when a member joins, but keep the original Provider available for withdrawal.
    const refused = /exclusively managed Workspace/;
    await assert.rejects(owner.resolveNativeProvider(instance, t.signal), refused);
    await assert.rejects(owner.resolveCredential(instance, t.signal), refused);
    assert.equal(credential.mock.callCount(), 0);
    await owner.resolveNativeProvider(instance, t.signal, "withdrawal");

    // Membership can also change during the operator read. Discard the returned credential.
    exclusive = true;
    await assert.rejects(owner.resolveCredential(instance, t.signal), refused);
    assert.equal(credential.mock.callCount(), 1);

    // An unavailable membership check after the read must also block disclosure.
    exclusive = true;
    membership.mock.mockImplementation(async () => {
      if (!exclusive) {
        throw new Error("Membership read unavailable");
      }
      return true;
    });
    await assert.rejects(
      owner.resolveCredential(instance, t.signal),
      /Membership read unavailable/,
    );
  } finally {
    credential.mock.restore();
    membership.mock.restore();
  }
}
