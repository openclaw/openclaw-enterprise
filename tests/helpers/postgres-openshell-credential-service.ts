import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import {
  MANAGED_BY,
  MANAGED_BY_LABEL,
  createOpenShellBackend,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import {
  credentialSourceDeliveryBinding,
  loadInstallationConfiguration,
} from "../../apps/controller/src/composition/installation-config.ts";
import {
  installCredentialServiceDriver,
  oauthIssuerForCredentialService,
} from "../../apps/controller/src/composition/credential-service.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { OpenShellCredentialServiceDriver } from "../../apps/controller/src/drivers/credential-service/openshell/driver.ts";
import { OpenClawController, type ControllerOptions } from "../../packages/occ/src/index.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "./default-users-iam.ts";
import { createCredentialProxyInstallationConfiguration } from "./installation-driver-configuration.ts";
import { useInstallationSecretDriver } from "./kubernetes-secret-core.ts";
import type { startOpenShellGitHubIssuer } from "./openshell-github-app-issuer.ts";
import { createPostgresAgentApp } from "./postgres-agent-app.mjs";
import { databaseUrl } from "./postgres-database.mjs";
import { createRuntimeLogComputeDriver } from "./runtime-logs.ts";
import { temporaryDirectory } from "./temporary-directory.mjs";

function required(name: string): string {
  const value = process.env[`OCC_TEST_OPENSHELL_CREDENTIAL_SERVICE_${name}`];
  assert.ok(value, `Missing OpenShell CredentialService test input: ${name}`);
  return value;
}

/** Use the real API, PostgreSQL and an exclusively owned Gateway without starting Kubernetes or an Agent. */
export async function createPostgresOpenShellCredentialService(
  t: TestContext,
  options: {
    publicOrigin?: string;
    now?: ControllerOptions["now"];
    operatorTls?: true;
    repeatableRead?: true;
    startGitHubIssuer?: typeof startOpenShellGitHubIssuer;
    liveGitHub?: boolean;
  } = {},
) {
  assert.ok(databaseUrl, "Prepare an owned PostgreSQL database before running this test.");
  const database = new URL(databaseUrl);
  assert.ok(
    database.protocol === "postgresql:" &&
      database.hostname === "127.0.0.1" &&
      database.username === "occ_app" &&
      database.pathname.startsWith("/openclaw_ci_"),
    "Use an isolated loopback PostgreSQL database with the limited application role.",
  );
  const endpoint = new URL(required("GATEWAY_ENDPOINT"));
  assert.equal(endpoint.protocol, "https:");
  assert.ok(["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname));

  const operatorTls = {
    certificatePath: required("OPERATOR_CERT_FILE"),
    privateKeyPath: required("OPERATOR_KEY_FILE"),
  };
  const ownerId = "openshell";
  const installationFixture = createCredentialProxyInstallationConfiguration();
  const { configuration, iam, compute, secret, sandbox } = installationFixture.drivers;
  const directory = await temporaryDirectory(t, "oce-openshell-credential-service-");
  const startup = (operator?: typeof operatorTls) =>
    JSON.stringify({
      occ: installationFixture.occ,
      ...(options.liveGitHub && {
        repository: { id: "repos", configuration: { sessionDurationSeconds: 600 } },
      }),
      presets: { includeDefaults: false },
      drivers: {
        configuration,
        iam,
        compute,
        secret,
        sandbox,
        credential_service: { id: ownerId, configuration: {} },
      },
      backend: [
        ...(options.liveGitHub
          ? [{ id: "github", type: "github", drivers: { repo: "repos" }, configuration: {} }]
          : []),
        {
          type: "openshell",
          id: "openshell-token-service-gateway",
          drivers: { sandbox: sandbox.id, credential_service: ownerId },
          configuration: {
            endpoint: endpoint.origin,
            ...(operator && { operatorTls: operator }),
            rootCertificatePath: required("CA_FILE"),
            auth: {
              mode: "mtls",
              certificatePath: required("MANAGEMENT_CERT_FILE"),
              privateKeyPath: required("MANAGEMENT_KEY_FILE"),
            },
          },
        },
      ],
    });
  async function load(name: string, operator?: typeof operatorTls) {
    const path = join(directory, name);
    await writeFile(path, startup(operator), { mode: 0o600 });
    return loadInstallationConfiguration({
      mode: "production",
      environment: { OCC_CONFIG_PATH: path },
    });
  }
  const loaded = await load("installation.yaml", options.operatorTls ? operatorTls : undefined);
  assert.ok(loaded?.openShellCredentialServiceBackend);
  const backend = loaded.openShellCredentialServiceBackend;
  const gatewayDefinition = loaded.installation.backend.find(({ type }) => type === "openshell");
  assert.ok(gatewayDefinition?.type === "openshell");
  const verificationBackend = createOpenShellBackend({
    ...gatewayDefinition,
    configuration: {
      ...gatewayDefinition.configuration,
      operatorTls,
    },
  });
  t.after(() => verificationBackend.client.close());
  const proxy = loaded.credentialDeliveryRegistration?.require("credential_proxy_delivery");
  assert.ok(proxy);
  // Resolve fixture-selected placement without allocating a Kubernetes Namespace or workload.
  const drivers = {
    ...loaded,
    computeDriver: createRuntimeLogComputeDriver({
      sandboxNamespaceName: kubernetesNamespaceName,
    }),
  };

  const authSecret = "openshell-credential-service-test-session-secret";
  const { app, createApp, controller, inject, pool, principal, state } =
    await createPostgresAgentApp(t, {
      label: "openshell-credential-service",
      ...(options.repeatableRead && {
        poolOptions: { options: "-c default_transaction_isolation=repeatable\\ read" },
      }),
      authSecret,
      requestAudit: true,
      repositoryAdmission: drivers.repositoryAdmission,
      controllerOptions: {
        ...(options.liveGitHub && { backends: drivers.installation.backend }),
        iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
        oauthIssuer: oauthIssuerForCredentialService(drivers),
        credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
        authenticationStateEncryptionSecret: authSecret,
        ...(options.now && { now: options.now }),
      },
      appOptions: {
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
  await controller.applyIAMConfiguration();
  const { core: occSecretStorage, driver: fixtureSecretDriver } =
    useInstallationSecretDriver(controller);

  // The fixture creates the Workspace that the Kubernetes Sandbox Driver would provision.
  // Source ownership and mutations use the production installer, HTTP handlers and Gateway.
  const createdNamespace = await inject("POST", "/namespaces", {
    name: `OpenShell custody proof ${randomUUID()}`,
  });
  assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
  const namespaceId: string = createdNamespace.json().data.id;
  const workspace = kubernetesNamespaceName(namespaceId);
  await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
  const github = await options.startGitHubIssuer?.(t, namespaceId);
  const client = backend.client.clientForNamespace(workspace);
  const { id: workspaceId } = await client
    .createWorkspace(
      workspace,
      { [MANAGED_BY_LABEL]: MANAGED_BY, "openclaw.dev/namespace-id": namespaceId },
      t.signal,
    )
    .catch((error: unknown) => {
      backend.client.close();
      throw error;
    });
  assert.ok(workspaceId);
  t.after(async () => {
    try {
      const signal = AbortSignal.timeout(15_000);
      const current = await client.getWorkspace(workspace, signal);
      if (current !== undefined) {
        assert.equal(
          current.id,
          workspaceId,
          "Cleanup owns only the Workspace created by this test.",
        );
        await client.deleteWorkspace(workspace, signal);
        assert.equal(await client.getWorkspace(workspace, signal), undefined);
      }
    } finally {
      backend.client.close();
    }
  });
  controller.registerDriver(proxy);
  controller.selectDriver("credential_proxy_delivery", proxy.id);
  await installCredentialServiceDriver(
    controller,
    {
      ...drivers,
      secretDriver: fixtureSecretDriver,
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
  const owner = controller.selectedDriver("credential_service");
  assert.ok(owner instanceof OpenShellCredentialServiceDriver);

  async function createDiscoveryWorker({ mountOperatorTls }: { mountOperatorTls: boolean }) {
    assert.ok(github);
    // Load fresh Gateway clients so the Worker cannot reuse the API's operator connection.
    const workerDrivers = await load(
      "worker.yaml",
      mountOperatorTls
        ? operatorTls
        : {
            certificatePath: join(directory, "unmounted.crt"),
            privateKeyPath: join(directory, "unmounted.key"),
          },
    );
    const gateway = workerDrivers?.openShellCredentialServiceBackend;
    assert.ok(workerDrivers && gateway);
    t.after(() => gateway.client.close());
    const worker = OpenClawController.forInstallation(
      controller.installation,
      { state, backends: workerDrivers.installation.backend },
      workerDrivers.repositoryAdmission,
    );
    await installCredentialServiceDriver(
      worker,
      { ...workerDrivers, computeDriver: drivers.computeDriver },
      state,
      { role: "worker", githubAppIssuerOptions: github.issuerOptions },
    );
    return worker;
  }

  const verifier = verificationBackend.client.credentialClientForNamespace(workspace);
  return {
    app,
    authSecret,
    createApp,
    createDiscoveryWorker,
    controller,
    inject,
    pool,
    principal,
    state,
    backend,
    namespaceId,
    workspace,
    workspaceId,
    client,
    verifier,
    owner,
    github,
    occSecretStorage,
    proxy,
  };
}

export async function checkWorkspaceMembership(
  t: TestContext,
  {
    owner,
    client,
    backend,
    workspace,
  }: Awaited<ReturnType<typeof createPostgresOpenShellCredentialService>>,
  instance: Parameters<OpenShellCredentialServiceDriver["resolveNativeProvider"]>[0],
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
