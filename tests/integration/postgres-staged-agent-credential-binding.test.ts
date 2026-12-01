import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import pg from "pg";

import {
  type KubernetesObject,
  type V1ConfigMap,
  type V1Deployment,
  type V1Secret,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { ObjectSerializer } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/serializer.js";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import { OAuthAccountTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { openShellProviderName } from "../../apps/controller/src/backends/openshell.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { gatewayStartupSourceDelivery } from "../../apps/controller/src/composition/token-service.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell.ts";
import { openShellCredentialProviderName } from "../../apps/controller/src/drivers/sandbox/openshell-credential-policy.ts";
import { stagedCredentialPolicies } from "../../apps/controller/src/drivers/sandbox/openshell-staged-credential-policy.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell-codex-artifacts.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/drivers/sandbox/openshell-gateway-client.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import {
  managedCliInstalls,
  managedMcpInstalls,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { refreshCodexOAuthGrant } from "../../apps/controller/src/drivers/token-service/codex-device-authorization.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import {
  ConfigurationValidationError,
  type AgentRevision,
  type CredentialProxyDriver,
  type CredentialSourceReference,
  type CredentialUpdateNotification,
  type PrivateSecretStore,
  type ResolvedCredential,
} from "../../packages/contracts/src/index.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import {
  DependencyUnavailableError,
  OpenClawController,
  PostgresWorkQueue,
  ResourceStateConflictError,
} from "../../packages/occ/src/index.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { jsonLineDestination } from "../helpers/json-lines.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { grpc, loader, openShellService, type Grpc } from "../helpers/openshell-grpc-sdk.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { selection as boxSelection } from "../fixtures/strands-box.ts";
import { tlsPinnedWorkspaceSetupCode } from "../fixtures/kubernetes-provider-endpoint.mjs";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { listen } from "../helpers/listen.ts";
import { databaseUrl } from "../helpers/postgres-database.mjs";
import { assertSameAnswer } from "../helpers/refusal-answers.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { digest } from "../helpers/kubernetes-routed-scenarios.mjs";
import type { FixtureDriver } from "../helpers/kubernetes-workspace-setup.ts";
import {
  createDedicatedDeployEnrollmentFixture,
  createDedicatedDeployKubernetesFixture,
} from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import { bindWireServer } from "../conformance/openshell-gateway-wire-fixture.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "./sandbox-driver-installation-fixture.ts";

type Wire = Record<string, unknown>;

async function controlledRetirementTransport(
  t: TestContext,
  namespaceId: string,
  workspace: string,
) {
  const copies = new Map<string, { provider?: Wire; profile?: Wire }>();
  let refused = false;
  let reads = 0;
  let effectivePolicyPermissive = false;
  let receiptRevoked = true;
  let sandboxCleanupRefused = false;
  const sandboxes = new Map<
    string,
    { sandbox: Wire; policyVersion: number; protectedRoute: { host: string; port: number } }
  >();
  const receipts = new Map<string, Wire>();
  const actions: string[] = [];
  const methods: Record<string, (request: Wire) => Wire | undefined> = {
    GetWorkspace: (request) => {
      reads++;
      assert.equal(request.name, workspace);
      return {
        workspace: {
          metadata: {
            id: "controlled-workspace",
            name: workspace,
            labels: {
              "app.kubernetes.io/managed-by": "openclaw-enterprise",
              "openclaw.dev/namespace-id": namespaceId,
            },
          },
        },
      };
    },
    GetSandbox: (request) => {
      const entry = sandboxes.get(String(request.name));
      return entry && { sandbox: entry.sandbox };
    },
    DeleteSandbox: (request) => {
      if (sandboxCleanupRefused) {
        throw Object.assign(new Error("Controlled Sandbox cleanup refusal"), {
          code: grpc.status.FAILED_PRECONDITION,
        });
      }
      sandboxes.delete(String(request.name));
      return { outcome: "DELETION_OUTCOME_COMPLETED" };
    },
    GetSandboxPolicyStatus: (request) => {
      const entry = sandboxes.get(String(request.sandbox));
      if (entry && entry.policyVersion > 1) {
        actions.push("policy-loaded");
      }
      return (
        entry && {
          revision: {
            version: entry.policyVersion,
            status: "POLICY_STATUS_LOADED",
            policy: (entry.sandbox.spec as Wire).policy,
          },
          active_version: entry.policyVersion,
        }
      );
    },
    GetSandboxConfig: (request) => {
      const entry = sandboxes.get(String(request.name));
      if (!entry) {
        return undefined;
      }
      const policy = structuredClone((entry.sandbox.spec as Wire).policy as Wire);
      for (const rule of Object.values(policy.network_policies as Record<string, Wire>)) {
        for (const endpoint of (rule.endpoints ?? []) as Wire[]) {
          if (endpoint.credential_binding) {
            endpoint.provider_credentialed = true;
          }
        }
      }
      if (effectivePolicyPermissive) {
        (policy.network_policies as Record<string, Wire>)["controlled-permissive"] = {
          name: "controlled-permissive",
          endpoints: [{ host: entry.protectedRoute.host, ports: [entry.protectedRoute.port] }],
        };
      }
      return {
        policy,
        version: entry.policyVersion,
        workspace,
        configuration_admitted: true,
      };
    },
    UpdateConfig: (request) => {
      const entry = sandboxes.get(String(request.sandbox));
      assert.ok(entry);
      const sandbox = entry.sandbox;
      assert.equal(
        String(request.expected_resource_version),
        (sandbox.metadata as Wire).resource_version,
      );
      (sandbox.spec as Wire).policy = request.policy;
      (sandbox.metadata as Wire).resource_version = String(
        BigInt(String((sandbox.metadata as Wire).resource_version)) + 1n,
      );
      entry.policyVersion += 1;
      actions.push("policy-reduced");
      return { version: entry.policyVersion, policy_hash: "a".repeat(64) };
    },
    DetachSandboxProvider: (request) => {
      const entry = sandboxes.get(String(request.sandbox));
      assert.ok(entry);
      const sandbox = entry.sandbox;
      const spec = sandbox.spec as Wire;
      const policy = spec.policy as Wire;
      const networks = policy.network_policies as Record<string, Wire>;
      assert.equal(
        Object.values(networks).some((rule) =>
          (rule.endpoints as Wire[]).some(
            (endpoint) =>
              (endpoint.credential_binding as Wire | undefined)?.provider === request.provider,
          ),
        ),
        false,
        "the loaded Sandbox policy must remove the credential route before detach",
      );
      assert.equal(request.sandbox, (sandbox.metadata as Wire).name);
      spec.providers = (spec.providers as string[]).filter((name) => name !== request.provider);
      const receipt = {
        receipt_id: randomUUID(),
        mutation_id: randomUUID(),
        kind: "PROVIDER_MUTATION_KIND_DETACH",
        workspace,
        provider: request.provider,
        desired: { sandbox_id: (sandbox.metadata as Wire).id, sandbox: request.sandbox },
        persisted_time: { seconds: String(Math.floor(Date.now() / 1000)), nanos: 0 },
      };
      receipts.set(receipt.receipt_id, receipt);
      actions.push("provider-detached");
      return { detached: true, receipt };
    },
    GetSandboxProviderStatus: (request) => {
      const receipt = receipts.get(String(request.receipt_id));
      assert.ok(receipt);
      assert.equal(request.receipt_id, receipt.receipt_id);
      actions.push(receiptRevoked ? "revoked-observed" : "receipt-pending-observed");
      return {
        status: {
          state: receiptRevoked
            ? "PROVIDER_READINESS_STATE_REVOKED"
            : "PROVIDER_READINESS_STATE_PENDING",
          receipt,
        },
      };
    },
    GetProvider: (request) => {
      const copy = copies.get(String(request.name));
      return copy?.provider && { provider: copy.provider };
    },
    ListProviders: (request) => {
      assert.equal((request.workspace_scope as Wire).workspace, workspace);
      return {
        providers: [...copies.values()].flatMap(({ provider }) => (provider ? [provider] : [])),
      };
    },
    GetProviderProfile: (request) => {
      const copy = copies.get(String(request.id));
      return copy?.profile && { profile: copy.profile };
    },
    ListProviderProfiles: (request) => {
      assert.equal((request.workspace_scope as Wire).workspace, workspace);
      return {
        profiles: [...copies.values()].flatMap(({ profile }) => (profile ? [profile] : [])),
      };
    },
    DeleteProvider: (request) => {
      if (refused) {
        throw Object.assign(new Error("Controlled native retirement refusal"), {
          code: grpc.status.FAILED_PRECONDITION,
        });
      }
      const attached = [...sandboxes].filter(([, { sandbox }]) =>
        ((sandbox.spec as Wire).providers as string[]).includes(String(request.name)),
      );
      if (attached.length > 0) {
        throw Object.assign(new Error("Provider remains attached"), {
          code: grpc.status.FAILED_PRECONDITION,
          details: `provider '${request.name}' is attached to sandbox(es): ${attached.map(([name]) => name).join(", ")}`,
        });
      }
      const copy = copies.get(String(request.name));
      if (copy) {
        delete copy.provider;
      }
      return { outcome: "DELETION_OUTCOME_COMPLETED" };
    },
    DeleteProviderProfile: (request) => {
      const copy = copies.get(String(request.id));
      if (copy) {
        delete copy.profile;
      }
      return { outcome: "DELETION_OUTCOME_COMPLETED" };
    },
  };
  const service = openShellService(
    grpc.loadPackageDefinition(
      loader.loadSync(
        join(
          import.meta.dirname,
          "../../apps/controller/src/drivers/sandbox/proto/openshell-gateway.proto",
        ),
        { keepCase: true, longs: String, enums: String, defaults: false, oneofs: true },
      ),
    ),
  );
  const server = new grpc.Server();
  server.addService(
    Object.fromEntries(
      Object.keys(methods).map((name) => {
        const definition = service[name];
        assert.ok(definition);
        return [name, definition];
      }),
    ),
    Object.fromEntries(
      Object.entries(methods).map(([name, handler]) => [
        name,
        (call: { request: Wire }, done: Grpc.sendUnaryData<Wire>) => {
          try {
            const reply = handler(call.request);
            done(reply ? null : { code: grpc.status.NOT_FOUND }, reply);
          } catch (error) {
            done(error as Error);
          }
        },
      ]),
    ),
  );
  const port = await bindWireServer(server);
  const client = new GrpcOpenShellGatewayClient({ endpoint: `127.0.0.1:${port}` });
  t.after(() => {
    client.close();
    server.forceShutdown();
  });
  return {
    client,
    seed(sourceId: string, name = openShellProviderName(sourceId)) {
      const ownership = {
        "app.kubernetes.io/managed-by": "openclaw-enterprise",
        "openclaw.dev/credential-source-id": sourceId,
        "openclaw.dev/namespace-id": namespaceId,
        "openclaw.dev/credential-proxy-delivery": "static",
      };
      copies.set(name, {
        provider: {
          metadata: { id: randomUUID(), name, workspace, resource_version: "1", labels: ownership },
          type: name,
          profile_workspace: workspace,
          config: { oce_source_version: randomUUID() },
        },
        profile: { id: name, resource_version: "1", annotations: ownership },
      });
    },
    seedSandbox(revision: Readonly<AgentRevision>, name: string, id: string) {
      assert.ok(revision.credentialDeployment && revision.sandboxPolicy);
      const { bindings, injectionPolicies } = revision.credentialDeployment;
      const request = injectionPolicies[0]!.allowedRequests[0]!;
      const { admitted } = stagedCredentialPolicies(
        { version: 1, network_policies: revision.sandboxPolicy.defaults },
        revision,
        revision.sandboxPolicy,
      );
      const sandbox = {
        metadata: {
          id,
          name,
          workspace,
          resource_version: "1",
          labels: {
            "app.kubernetes.io/managed-by": "openclaw-enterprise",
            "openclaw.dev/namespace": namespaceId,
            "openclaw.dev/agent": revision.agentId,
            "openclaw.dev/revision": revision.id,
          },
          annotations: {
            "openclaw.dev/namespace-id": namespaceId,
            "openclaw.dev/agent-id": revision.agentId,
            "openclaw.dev/revision-id": revision.id,
            "openclaw.dev/configuration-id": revision.configurationId,
          },
        },
        spec: {
          providers: bindings.map(openShellCredentialProviderName),
          provider_attachment_epoch: randomUUID(),
          policy: admitted,
        },
      };
      sandboxes.set(name, {
        sandbox,
        policyVersion: 1,
        protectedRoute: { host: request.host, port: request.ports[0]!.from },
      });
    },
    sandbox(name: string) {
      return sandboxes.get(name)?.sandbox;
    },
    actions,
    get reads() {
      return reads;
    },
    set refused(value: boolean) {
      refused = value;
    },
    set effectivePolicyPermissive(value: boolean) {
      effectivePolicyPermissive = value;
    },
    set receiptRevoked(value: boolean) {
      receiptRevoked = value;
    },
    set sandboxCleanupRefused(value: boolean) {
      sandboxCleanupRefused = value;
    },
  };
}

test(
  "public managed Source enrollment and active staged Agent withdrawal preserve custody",
  {
    skip: databaseUrl ? false : "Set OCC_TEST_DATABASE_URL to a migrated PostgreSQL fixture.",
  },
  async (t) => {
    const logs: unknown[] = [];
    const { app, controller, createApp, inject, pool, principal, state, adminAccount } =
      await createPostgresAgentApp(t, {
        label: "staged-agent-credential-binding",
        authSecret: "staged-agent-credential-binding-session-secret",
        requestAudit: true,
        controllerOptions: {
          ...installationControllerOptions(undefined),
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
          recordOperations: true,
        },
        appOptions: {
          logger: createOccLogger({
            component: "managed-source-enrollment-test",
            destination: jsonLineDestination(logs),
          }),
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
    // The selected owner and Secret Driver are concrete; only the Kubernetes API transport is simulated.
    const { core, driver } = useInstallationSecretDriver(controller);
    // Controlled pre-write supplier failures exercise the privacy boundary; normal custody uses the concrete Secret Driver.
    const privateStore = driver.privateSecrets;
    assert.ok(privateStore);
    let controlledStoreFailure: Error | undefined;
    const sourceCountsBeforeCustody: number[] = [];
    const ownerStore: PrivateSecretStore = {
      create: async (ref, value) => {
        // An independent connection must not see an OCC reservation before TokenService takes custody.
        const existing = await pool.query(
          "SELECT count(*)::int AS count FROM occ.credential_sources WHERE namespace_id=$1",
          [namespaceId],
        );
        sourceCountsBeforeCustody.push(existing.rows[0].count);
        await privateStore.create(ref, value);
      },
      update: async (ref, value) => {
        if (controlledStoreFailure !== undefined) {
          const failure = controlledStoreFailure;
          controlledStoreFailure = undefined;
          throw failure;
        }
        await privateStore.update(ref, value);
      },
      compareAndSwap: (ref, expected, value) => privateStore.compareAndSwap(ref, expected, value),
      withValue: (ref, use) => privateStore.withValue(ref, use),
      delete: (ref) => privateStore.delete(ref),
    };
    const storeIdentity = randomUUID();
    const instanceId = await controller.activateTokenServiceInstance(
      "selected-owner",
      storeIdentity,
    );
    const notifications: {
      notification: CredentialUpdateNotification;
      resolved: ResolvedCredential;
    }[] = [];
    let controlledDeliveryFailure: Error | undefined;
    const notify: NonNullable<CredentialProxyDriver["notifyCredentialUpdated"]> = async (
      notification,
      resolveCredential,
      signal,
    ) => {
      signal.throwIfAborted();
      notifications.push({ notification, resolved: await resolveCredential() });
      if (controlledDeliveryFailure !== undefined) {
        const error = controlledDeliveryFailure;
        controlledDeliveryFailure = undefined;
        throw error;
      }
    };
    const owner = new OCCTokenServiceDriver(
      "selected-owner",
      controller.installation.id,
      ownerStore,
      instanceId,
      state,
      { notifyCredentialUpdated: notify },
      new OAuthAccountTokens(
        state,
        ownerStore,
        controller.resolveConnectionClient.bind(controller),
        refreshCodexOAuthGrant,
      ),
    );
    controller.registerDriver(owner);
    controller.selectDriver("token_service", owner.id);

    const createdNamespace = await inject("POST", "/namespaces", {
      name: `Draft ${randomUUID()}`,
    });
    assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
    const namespaceId: string = createdNamespace.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    const configuration = await inject("POST", `${base}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    });
    assert.equal(configuration.statusCode, 201, configuration.body);
    const configurationId: string = configuration.json().data.id;

    const enrollmentMaterial = randomUUID();
    const material = [enrollmentMaterial];
    const publicResponses: string[] = [];
    const remember = <T extends { body: string }>(response: T): T => {
      publicResponses.push(response.body);
      return response;
    };
    // A definitive static-owner input refusal is a client error and leaves no enrolled Source.
    const invalidMaterial = randomUUID();
    material.push(invalidMaterial);
    const invalidSource = remember(
      await inject("POST", `${base}/credential-sources`, {
        name: "Invalid static source",
        type: "static",
        config: { unsupported: "setting" },
        secret: invalidMaterial,
      }),
    );
    assert.equal(invalidSource.statusCode, 400, invalidSource.body);
    assert.equal(invalidSource.json().error.code, "INVALID_REQUEST");
    assert.equal(
      invalidSource.json().error.message,
      "Static sources accept an approved provider_preset configuration. Supply one nonempty UTF-8 credential without NUL; its encoded value must fit the Secret storage limit.",
    );
    const invalidPreset = remember(
      await inject("POST", `${base}/credential-sources`, {
        name: "Invalid preset",
        type: "static",
        config: { provider_preset: "unknown" },
        secret: invalidMaterial,
      }),
    );
    assert.equal(invalidPreset.statusCode, 400, invalidPreset.body);
    assert.deepEqual(invalidPreset.json().error, {
      code: "INVALID_REQUEST",
      message: "Choose an approved credential source provider preset.",
      details: [{ path: "/config/provider_preset", code: "INVALID_VALUE" }],
    });
    assert.deepEqual((await inject("GET", `${base}/credential-sources`)).json().data, []);
    // Template selection is validated before the concrete TokenService takes custody.
    const template = await inject("POST", "/connection-templates", {
      namespaceId,
      displayName: "Plugin API access",
      mode: "static_bearer",
      destinations: [{ method: "GET", host: "api.example.test", port: 443, path: "/v1/**" }],
    });
    assert.equal(template.statusCode, 201, template.body);
    const templateId: string = template.json().data.id;
    const selectedMaterial = randomUUID();
    material.push(selectedMaterial);
    const selectedBody = {
      name: "Plugin Source",
      type: "static",
      connectionTemplateId: templateId,
      secret: selectedMaterial,
    };
    // A Template scoped to the first ready Namespace is unavailable in another real Namespace.
    const otherNamespace = await inject("POST", "/namespaces", { name: `Other ${randomUUID()}` });
    assert.equal(otherNamespace.statusCode, 201, otherNamespace.body);
    const otherNamespaceId: string = otherNamespace.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, otherNamespaceId, "ready");
    const otherBase = `/namespaces/${otherNamespaceId}`;
    const foreign = remember(await inject("POST", `${otherBase}/credential-sources`, selectedBody));
    assert.equal(foreign.statusCode, 404, foreign.body);
    assert.deepEqual(
      sourceCountsBeforeCustody,
      [],
      "foreign Template selection must fail before custody",
    );
    assert.deepEqual((await inject("GET", `${otherBase}/credential-sources`)).json().data, []);

    // Installation-wide Templates are available in either ready Namespace.
    const installedTemplate = await inject("POST", "/connection-templates", {
      displayName: "Installed API access",
      mode: "static_bearer",
      destinations: [{ method: "GET", host: "api.example.test", port: 443, path: "/shared/**" }],
    });
    assert.equal(installedTemplate.statusCode, 201, installedTemplate.body);
    const installedTemplateId: string = installedTemplate.json().data.id;
    const installedSource = remember(
      await inject("POST", `${otherBase}/credential-sources`, {
        ...selectedBody,
        name: "Installed Source",
        connectionTemplateId: installedTemplateId,
      }),
    );
    assert.equal(installedSource.statusCode, 201, installedSource.body);
    assert.equal(installedSource.json().data.connectionTemplateId, installedTemplateId);
    assert.equal(Object.hasOwn(installedSource.json().data, "connectionTemplateVersion"), false);
    assert.equal(
      (await inject("DELETE", `${otherBase}/credential-sources/${installedSource.json().data.id}`))
        .statusCode,
      204,
    );
    assert.equal(
      (await inject("DELETE", `/connection-templates/${installedTemplateId}`)).statusCode,
      204,
    );
    sourceCountsBeforeCustody.length = 0;

    // A Source selects identity only; a caller cannot pin a Template version in this API.
    const versionSelection = remember(
      await inject("POST", `${base}/credential-sources`, {
        ...selectedBody,
        connectionTemplateVersion: 1,
      }),
    );
    assert.equal(versionSelection.statusCode, 400, versionSelection.body);
    const catalog = await inject("GET", "/connection-templates");
    assert.equal(catalog.statusCode, 200, catalog.body);
    const oauthTemplate = catalog
      .json()
      .data.find((entry: { current: { mode: string } }) => entry.current.mode !== "static_bearer");
    assert.ok(oauthTemplate);
    const wrongMode = remember(
      await inject("POST", `${base}/credential-sources`, {
        ...selectedBody,
        connectionTemplateId: oauthTemplate.id,
      }),
    );
    assert.equal(wrongMode.statusCode, 409, wrongMode.body);
    const mixed = remember(
      await inject("POST", `${base}/credential-sources`, {
        ...selectedBody,
        config: { provider_preset: "openai" },
      }),
    );
    assert.equal(mixed.statusCode, 409, mixed.body);
    assert.deepEqual(
      sourceCountsBeforeCustody,
      [],
      "invalid Template selection must not reach private custody",
    );
    const enrolled = remember(await inject("POST", `${base}/credential-sources`, selectedBody));
    assert.equal(enrolled.statusCode, 201, enrolled.body);
    const selectedId: string = enrolled.json().data.id;
    const addPreset = remember(
      await inject("PATCH", `${base}/credential-sources/${selectedId}`, {
        config: { provider_preset: "openai" },
      }),
    );
    assert.equal(addPreset.statusCode, 409, addPreset.body);
    // The limited application role cannot bypass the same persisted policy boundary.
    await assert.rejects(
      pool.query("UPDATE occ.credential_sources SET config=$2::jsonb WHERE id=$1", [
        selectedId,
        JSON.stringify({ provider_preset: "openai" }),
      ]),
      { code: "23514" },
    );
    const advanced = await inject("PATCH", `/connection-templates/${templateId}`, {
      mode: "static_bearer",
      destinations: [{ method: "GET", host: "api.example.test", port: 443, path: "/v2/**" }],
    });
    assert.equal(advanced.statusCode, 200, advanced.body);
    assert.equal(advanced.json().data.current.version, 2);
    // Updating the Template preserves the existing association and permits selection by the same ID.
    const afterUpdate = remember(
      await inject("POST", `${base}/credential-sources`, {
        ...selectedBody,
        name: "Updated Template Source",
      }),
    );
    assert.equal(afterUpdate.statusCode, 201, afterUpdate.body);
    assert.equal(afterUpdate.json().data.connectionTemplateId, templateId);
    assert.equal(Object.hasOwn(afterUpdate.json().data, "connectionTemplateVersion"), false);
    assert.equal(
      (await inject("DELETE", `${base}/credential-sources/${afterUpdate.json().data.id}`))
        .statusCode,
      204,
    );
    const selectedReplacement = randomUUID();
    material.push(selectedReplacement);
    const selectedUpdate = remember(
      await inject("PATCH", `${base}/credential-sources/${selectedId}`, {
        secret: selectedReplacement,
      }),
    );
    assert.equal(selectedUpdate.statusCode, 200, selectedUpdate.body);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.notification.sourceRef.id, selectedId);
    assert.equal(notifications[0]?.resolved.credential, selectedReplacement);
    const selectedRead = remember(await inject("GET", `${base}/credential-sources/${selectedId}`));
    const selectedList = remember(await inject("GET", `${base}/credential-sources`));
    assert.equal(selectedRead.statusCode, 200, selectedRead.body);
    assert.equal(selectedList.statusCode, 200, selectedList.body);
    const listed = selectedList
      .json()
      .data.find((entry: { id: string }) => entry.id === selectedId);
    for (const projected of [
      enrolled.json().data,
      selectedUpdate.json().data,
      selectedRead.json().data,
      listed,
    ]) {
      assert.equal(projected?.connectionTemplateId, templateId);
      assert.equal(Object.hasOwn(projected, "connectionTemplateVersion"), false);
    }
    // The Template cannot be removed while a Source references it. Deleting the Source
    // through the TokenService releases its immutable Template reference.
    assert.equal((await inject("DELETE", `/connection-templates/${templateId}`)).statusCode, 409);
    assert.equal(
      (await inject("DELETE", `${base}/credential-sources/${selectedId}`)).statusCode,
      204,
    );
    sourceCountsBeforeCustody.length = 0;
    notifications.length = 0;
    // Enrollment must reach the selected concrete TokenService through the supported Source route.
    const createdSource = remember(
      await inject("POST", `${base}/credential-sources`, {
        name: "Private source",
        type: "static",
        config: { provider_preset: "openai" },
        secret: enrollmentMaterial,
      }),
    );
    assert.equal(createdSource.statusCode, 201, createdSource.body);
    assert.deepEqual(sourceCountsBeforeCustody, [0]);
    const source = createdSource.json().data;
    const sourceId = source.id;
    // Nor can the application role attach a Template to an existing model-preset Source.
    await assert.rejects(
      pool.query("UPDATE occ.credential_sources SET connection_template_id=$2 WHERE id=$1", [
        sourceId,
        templateId,
      ]),
      { code: "42501" },
    );
    assert.equal((await inject("DELETE", `/connection-templates/${templateId}`)).statusCode, 204);
    const sourceRef: CredentialSourceReference = {
      kind: "credential_source",
      namespaceId,
      id: sourceId,
    };
    const sourcePath = `${base}/credential-sources/${sourceId}`;
    const assertPublicSource = (value: Record<string, unknown>) => {
      assert.equal(value.id, sourceId);
      assert.equal(value.type, "static");
      assert.deepEqual(value.config, { provider_preset: "openai" });
      assert.equal(Object.hasOwn(value, "connectionTemplateId"), false);
      assert.equal(Object.hasOwn(value, "connectionTemplateVersion"), false);
      for (const privateField of [
        "secret",
        "secrets",
        "ownerCapability",
        "driverId",
        "tokenServiceInstanceId",
      ]) {
        assert.equal(Object.hasOwn(value, privateField), false, privateField);
      }
    };
    assertPublicSource(source);
    const sourceRead = remember(await inject("GET", sourcePath));
    assert.equal(sourceRead.statusCode, 200, sourceRead.body);
    assertPublicSource(sourceRead.json().data);
    const sourceList = remember(await inject("GET", `${base}/credential-sources`));
    assert.equal(sourceList.statusCode, 200, sourceList.body);
    assert.equal(sourceList.json().data.length, 1);
    assertPublicSource(sourceList.json().data[0]);

    const recorded = await state.read((view) =>
      view.credentialSources.findCredentialSource(namespaceId, sourceId),
    );
    assert.ok(recorded?.ownerCapability === "token_service");
    assert.equal(JSON.stringify(recorded).includes(enrollmentMaterial), false);
    assert.equal(
      (
        await pool.query("SELECT count(*)::int AS count FROM occ.secrets WHERE namespace_id=$1", [
          namespaceId,
        ])
      ).rows[0].count,
      0,
    );
    const resolve = async () =>
      (
        await owner.resolveCredential(
          {
            sourceRef,
            tokenServiceInstanceId: instanceId,
          },
          AbortSignal.timeout(5_000),
        )
      ).credential;
    assert.equal(await resolve(), enrollmentMaterial);

    // A public producer must leave a visible deletion blocker until its Source is retired.
    const sourceBlocker = async () => {
      const deletion = await inject("DELETE", base);
      assert.equal(deletion.statusCode, 409, deletion.body);
      assert.equal(deletion.json().error.code, "NAMESPACE_NOT_EMPTY");
      return deletion
        .json()
        .error.remainingResources.find(
          (item: { kind: string }) => item.kind === "credential sources",
        );
    };
    assert.deepEqual(await sourceBlocker(), {
      kind: "credential sources",
      count: 1,
      ids: [sourceId],
    });

    // After restart without the recorded owner selected, metadata remains available from
    // PostgreSQL while operations requiring the credential owner still fail closed.
    const restarted = new OpenClawController(controller.installation, {
      state,
      recordOperations: false,
    });
    for (const capability of ["iam", "compute", "configuration", "secret"] as const) {
      const selected = controller.selectedDriver(capability);
      restarted.registerDriver(selected);
      restarted.selectDriver(capability, selected.id);
    }
    const restartedApp = createApp(restarted);
    const restartedSession = await signInToControllerApp(restartedApp, adminAccount);
    const restartedHeaders = {
      host: new URL(restartedSession.origin).host,
      ...authenticatedHeaders(restartedSession),
    };
    const sourceReadWithoutOwner = remember(
      await restartedApp.inject({ method: "GET", url: sourcePath, headers: restartedHeaders }),
    );
    assert.equal(sourceReadWithoutOwner.statusCode, 200, sourceReadWithoutOwner.body);
    assertPublicSource(sourceReadWithoutOwner.json().data);
    const sourceListWithoutOwner = remember(
      await restartedApp.inject({
        method: "GET",
        url: `${base}/credential-sources`,
        headers: restartedHeaders,
      }),
    );
    assert.equal(sourceListWithoutOwner.statusCode, 200, sourceListWithoutOwner.body);
    assert.equal(sourceListWithoutOwner.json().data.length, 1);
    assertPublicSource(sourceListWithoutOwner.json().data[0]);
    for (const harnessAuth of [null, { method: "credential_source", sourceId }]) {
      const unavailable = await restartedApp.inject({
        method: "POST",
        url: `${base}/agents`,
        headers: restartedHeaders,
        payload: {
          name: `Owner unavailable ${randomUUID()}`,
          configurationId,
          harnessAuth,
          credentialSources: [{ sourceId }],
        },
      });
      assert.equal(unavailable.statusCode, 503, unavailable.body);
      assert.equal(unavailable.json().error.code, "DEPENDENCY_UNAVAILABLE");
    }

    // The account's Namespace role permits Agent creation/deployment and Namespace/Configuration read,
    // but deliberately has no credential-source permission. The public IAM route creates exact grants.
    const roleId = `role-${randomUUID()}`;
    await pool.query("INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)", [
      roleId,
      "Agent author",
      JSON.stringify([
        { action: "create", resourceKind: "agent" },
        { action: "deploy", resourceKind: "agent" },
        { action: "update", resourceKind: "agent" },
        { action: "read", resourceKind: "configuration" },
        { action: "read", resourceKind: "namespace" },
      ]),
    ]);
    const email = `author-${randomUUID()}@example.test`;
    const password = randomUUID();
    const account = await inject("POST", "/api/auth/accounts", {
      name: "Agent author",
      email,
      password,
      roleId,
    });
    assert.equal(account.statusCode, 201, account.body);
    const authorId: string = account.json().data.principalId;
    await pool.query(
      "INSERT INTO occ.iam_access_bindings (id,namespace_id,identity_subject_id,role_id) VALUES ($1,$2,$3,$4)",
      [`binding-${randomUUID()}`, namespaceId, authorId, roleId],
    );
    const session = await signInToControllerApp(app, { email, password });
    const memberRequest = (
      method: "GET" | "POST" | "PATCH" | "DELETE",
      url: string,
      payload?: object,
      selectedApp = app,
    ) =>
      selectedApp.inject({
        method,
        url,
        headers: {
          host: new URL(session.origin).host,
          ...authenticatedHeaders(session),
        },
        ...(payload === undefined ? {} : { payload }),
      });
    // Direct metadata listing still requires exact Source read authority. This member can
    // read the Namespace but has no grant on the managed Source.
    const restartedMemberSession = await signInToControllerApp(restartedApp, { email, password });
    const hiddenWithoutOwner = await restartedApp.inject({
      method: "GET",
      url: `${base}/credential-sources`,
      headers: {
        host: new URL(restartedMemberSession.origin).host,
        ...authenticatedHeaders(restartedMemberSession),
      },
    });
    assert.equal(hiddenWithoutOwner.statusCode, 200, hiddenWithoutOwner.body);
    assert.deepEqual(hiddenWithoutOwner.json().data, []);

    // An unauthorized creator must receive an attributable denial before OCC validates
    // the schema-valid but unavailable Template and unrecognized preset in the request body.
    const deniedEnrollmentMaterial = randomUUID();
    material.push(deniedEnrollmentMaterial);
    const deniedEnrollment = remember(
      await memberRequest("POST", `${base}/credential-sources`, {
        name: "Unauthorized source",
        type: "static",
        config: { provider_preset: "unknown" },
        connectionTemplateId: `ctp_${randomUUID()}`,
        secret: deniedEnrollmentMaterial,
      }),
    );
    assert.equal(deniedEnrollment.statusCode, 403, deniedEnrollment.body);
    const enrollmentDenial = await pool.query(
      `SELECT kind,outcome FROM occ.audit_events
       WHERE action='openclaw.credential_sources.create' AND resource_id=$1 AND actor_id=$2`,
      [namespaceId, authorId],
    );
    assert.deepEqual(enrollmentDenial.rows, [{ kind: "authorization_denial", outcome: "denied" }]);
    const deniedMaterial = randomUUID();
    material.push(deniedMaterial);
    // Source update authorization must conceal whether the requested Source exists.
    await assertSameAnswer(
      async (id) => {
        const response = remember(
          await memberRequest("PATCH", `${base}/credential-sources/${id}`, {
            secret: deniedMaterial,
          }),
        );
        return { status: response.statusCode, body: response.json() };
      },
      [sourceId, `cs_${randomUUID()}`],
      { label: "unauthorized Source update" },
    );
    assert.equal(await resolve(), enrollmentMaterial);
    const denialAudit = await pool.query(
      `SELECT kind,outcome FROM occ.audit_events
       WHERE action='openclaw.credential_sources.update' AND resource_id=$1 AND actor_id=$2`,
      [sourceId, authorId],
    );
    assert.deepEqual(denialAudit.rows, [{ kind: "authorization_denial", outcome: "denied" }]);
    const updateRole = await inject("POST", `${base}/iam/roles`, {
      name: "Exact source updater",
      permissions: [{ action: "update", resourceKind: "credential_source" }],
    });
    assert.equal(updateRole.statusCode, 201, updateRole.body);
    const updateGrant = await inject("POST", `${base}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: authorId,
      roleId: updateRole.json().data.id,
      resourceKind: "credential_source",
      resourceId: sourceId,
    });
    assert.equal(updateGrant.statusCode, 201, updateGrant.body);
    // Exact update is sufficient: dispatch may inspect the server-owned Source without requiring caller read.
    const unreadable = remember(await memberRequest("GET", sourcePath));
    assert.equal(unreadable.statusCode, 403, unreadable.body);
    const replacementMaterial = randomUUID();
    material.push(replacementMaterial);
    const updated = remember(
      await memberRequest("PATCH", sourcePath, {
        secret: replacementMaterial,
      }),
    );
    assert.equal(updated.statusCode, 200, updated.body);
    assertPublicSource(updated.json().data);
    assert.equal(await resolve(), replacementMaterial);
    assert.equal(notifications.length, 1);
    const delivered = notifications[0]!;
    assert.ok(delivered.resolved.version);

    // Delivery happens after custody commits. A failed push reports failure without restoring
    // the old credential or exposing the submitted value through the API, log, or audit.
    const deliveryFailureMaterial = randomUUID();
    material.push(deliveryFailureMaterial);
    const deliveryLogOffset = logs.length;
    controlledDeliveryFailure = new Error(`Controlled delivery failure ${deliveryFailureMaterial}`);
    const failedDelivery = remember(
      await memberRequest("PATCH", sourcePath, { secret: deliveryFailureMaterial }),
    );
    assert.equal(controlledDeliveryFailure, undefined, "the delivery failure must be reached");
    assert.equal(failedDelivery.statusCode, 503, failedDelivery.body);
    assert.deepEqual(failedDelivery.json().error, {
      code: "DEPENDENCY_UNAVAILABLE",
      message: "The credential source was updated, but credential delivery failed.",
    });
    assert.equal(await resolve(), deliveryFailureMaterial);
    assert.equal(notifications.length, 2);
    const refusedDelivery = notifications[1]!;
    assert.ok(refusedDelivery.resolved.version);
    assert.notEqual(refusedDelivery.resolved.version, delivered.resolved.version);
    assert.deepEqual(refusedDelivery.notification, {
      sourceRef,
      version: refusedDelivery.resolved.version,
    });
    assert.equal(refusedDelivery.resolved.credential, deliveryFailureMaterial);
    assert.deepEqual(
      (await pool.query("SELECT state,config FROM occ.credential_sources WHERE id=$1", [sourceId]))
        .rows,
      [{ state: "ready", config: { provider_preset: "openai" } }],
    );
    const deliveryLog = logs
      .slice(deliveryLogOffset)
      .find(
        (entry) => (entry as Record<string, unknown>).event === "credential.delivery_failed",
      ) as Record<string, unknown> | undefined;
    assert.ok(deliveryLog, "the delivery refusal must be logged separately from custody success");
    assert.deepEqual(
      {
        namespaceId: deliveryLog.namespaceId,
        credentialSourceId: deliveryLog.credentialSourceId,
        code: deliveryLog.code,
      },
      { namespaceId, credentialSourceId: sourceId, code: "CREDENTIAL_DELIVERY_FAILED" },
    );
    const deliveryAudit = await pool.query<{
      actor_id: string;
      outcome: string;
      reason_code: string | null;
    }>(
      `SELECT actor_id,outcome,details->'__occAuditMetadata'->>'reasonCode' AS reason_code
       FROM occ.audit_events AS a WHERE namespace_id=$1 AND resource_id=$2
         AND action='openclaw.credential_sources.update'
         AND details->'__occAuditMetadata'->>'requestId'=$3 ORDER BY outcome`,
      [namespaceId, sourceId, failedDelivery.headers["x-request-id"]],
    );
    assert.deepEqual(deliveryAudit.rows, [
      { actor_id: authorId, outcome: "failure", reason_code: "CREDENTIAL_DELIVERY_FAILED" },
      { actor_id: authorId, outcome: "success", reason_code: null },
    ]);

    // A supplier error may include material. The API must sanitize the response, log, and durable failure audit.
    for (const [errorType, status] of [
      [ResourceStateConflictError, 409],
      [DependencyUnavailableError, 503],
    ] as const) {
      const submittedMaterial = randomUUID();
      material.push(submittedMaterial);
      const configBefore = (
        await pool.query("SELECT config FROM occ.credential_sources WHERE id=$1", [sourceId])
      ).rows[0].config;
      const logOffset = logs.length;
      controlledStoreFailure = new errorType(`Controlled supplier failure ${submittedMaterial}`);
      const refused = remember(
        await memberRequest("PATCH", sourcePath, { secret: submittedMaterial }),
      );
      assert.equal(
        controlledStoreFailure,
        undefined,
        "the controlled store failure must be reached",
      );
      assert.equal(refused.statusCode, status, refused.body);
      assert.equal(refused.body.includes(submittedMaterial), false);
      assert.equal(await resolve(), deliveryFailureMaterial);
      assert.deepEqual(
        (await pool.query("SELECT config FROM occ.credential_sources WHERE id=$1", [sourceId]))
          .rows[0].config,
        configBefore,
      );
      const attemptLogs = logs.slice(logOffset);
      assert.ok(attemptLogs.length > 0, "the actual API logger must record the failed PATCH");
      assert.equal(JSON.stringify(attemptLogs).includes(submittedMaterial), false);
      const attemptAudit = await pool.query(
        `SELECT action,outcome,to_jsonb(a)::text AS event FROM occ.audit_events AS a
         WHERE namespace_id=$1 AND details->'__occAuditMetadata'->>'requestId'=$2`,
        [namespaceId, refused.headers["x-request-id"]],
      );
      assert.ok(
        attemptAudit.rows.some(
          (row: { action: string; outcome: string }) =>
            row.action === "openclaw.credential_sources.update" && row.outcome === "failure",
        ),
        "the failed external update must leave an attributable durable mutation audit",
      );
      assert.equal(JSON.stringify(attemptAudit.rows).includes(submittedMaterial), false);
    }
    const createAgent = (credentialSources = [{ sourceId }]) =>
      memberRequest("POST", `${base}/agents`, {
        name: `Agent ${randomUUID()}`,
        configurationId,
        harnessAuth: { method: "credential_source", sourceId },
        credentialSources,
      });
    const denied = await createAgent();
    assert.equal(denied.statusCode, 403, denied.body);
    const sourceRole = await inject("POST", `${base}/iam/roles`, {
      name: "Exact source operator",
      permissions: [{ action: "operate", resourceKind: "credential_source" }],
    });
    assert.equal(sourceRole.statusCode, 201, sourceRole.body);
    const grantSource = (subjectId: string) =>
      inject("POST", `${base}/iam/access-bindings`, {
        subjectKind: "identity",
        subjectId,
        roleId: sourceRole.json().data.id,
        resourceKind: "credential_source",
        resourceId: sourceId,
      });
    const authorGrant = await grantSource(authorId);
    assert.equal(authorGrant.statusCode, 201, authorGrant.body);

    // Exact source authorization does not permit a staged source to be attached for an
    // unreviewed consumer. Agent drafts can select it only for Harness authentication.
    const unattached = await memberRequest("POST", `${base}/agents`, {
      name: `Unattached source ${randomUUID()}`,
      configurationId,
      harnessAuth: null,
      credentialSources: [{ sourceId }],
    });
    assert.equal(unattached.statusCode, 409, unattached.body);
    assert.match(unattached.json().error.message, /must authenticate the selected Agent Harness/i);

    const createdAgent = await createAgent();
    assert.equal(createdAgent.statusCode, 201, createdAgent.body);
    const agent = createdAgent.json().data;
    assert.deepEqual(agent.credentialSources, [{ sourceId }]);

    const duplicate = await createAgent([{ sourceId }, { sourceId }]);
    assert.equal(duplicate.statusCode, 400, duplicate.body);
    assert.equal(duplicate.json().error.code, "INVALID_REQUEST");
    assert.match(duplicate.json().error.message, /credentialSources.*no duplicate items/u);
    assert.deepEqual(duplicate.json().error.details, [
      { path: "/credentialSources", code: "INVALID_VALUE" },
    ]);

    // The request limit applies before OCC looks up any of the additional Source IDs.
    const oversized = await memberRequest("PATCH", `${base}/agents/${agent.id}`, {
      configurationId,
      credentialSources: [
        { sourceId },
        ...Array.from({ length: 64 }, () => ({ sourceId: `cs_${randomUUID()}` })),
      ],
    });
    assert.equal(oversized.statusCode, 400, oversized.body);
    assert.equal(oversized.json().error.code, "INVALID_REQUEST");
    assert.match(oversized.json().error.message, /credentialSources.*at most 64 items/u);
    const unchangedAgent = await inject("GET", `${base}/agents/${agent.id}`);
    assert.equal(unchangedAgent.statusCode, 200, unchangedAgent.body);
    assert.deepEqual(unchangedAgent.json().data.credentialSources, [{ sourceId }]);

    // The actual Agent draft now references this source. A policy reduction must wait for
    // withdrawal, including when submitted with a new secret. Rejection must precede custody.
    const refusedMaterial = randomUUID();
    material.push(refusedMaterial);
    const removedPreset = remember(await memberRequest("PATCH", sourcePath, { config: {} }));
    assert.equal(removedPreset.statusCode, 409, removedPreset.body);
    const combinedReduction = remember(
      await memberRequest("PATCH", sourcePath, {
        config: {},
        secret: refusedMaterial,
      }),
    );
    assert.equal(combinedReduction.statusCode, 409, combinedReduction.body);
    assert.equal(await resolve(), deliveryFailureMaterial);
    const unknownPreset = remember(
      await memberRequest("PATCH", sourcePath, {
        config: { provider_preset: "unknown" },
      }),
    );
    assert.equal(unknownPreset.statusCode, 400, unknownPreset.body);
    const noOp = remember(
      await memberRequest("PATCH", sourcePath, {
        config: { provider_preset: "openai" },
      }),
    );
    assert.equal(noOp.statusCode, 200, noOp.body);
    assertPublicSource(noOp.json().data);
    const boundMaterial = randomUUID();
    material.push(boundMaterial);
    const combinedNoOp = remember(
      await memberRequest("PATCH", sourcePath, {
        config: { provider_preset: "openai" },
        secret: boundMaterial,
      }),
    );
    assert.equal(combinedNoOp.statusCode, 200, combinedNoOp.body);
    assertPublicSource(combinedNoOp.json().data);
    assert.equal(await resolve(), boundMaterial);
    const blockedDelete = remember(await inject("DELETE", sourcePath));
    assert.equal(blockedDelete.statusCode, 409, blockedDelete.body);

    // Keeping the selected source and the existing list remains a valid update.
    const retained = await inject("PATCH", `${base}/agents/${agent.id}`, {
      configurationId,
      harnessAuth: { method: "credential_source", sourceId },
    });
    assert.equal(retained.statusCode, 200, retained.body);
    assert.deepEqual(retained.json().data.credentialSources, [{ sourceId }]);

    // The retained-owner check must finish while a separate transaction holds the source row;
    // otherwise selecting a Secret first can create a source/Secret lock inversion.
    const sourceLock = await pool.connect();
    let pending: Promise<Awaited<ReturnType<typeof inject>>> | undefined;
    try {
      await sourceLock.query("BEGIN");
      const held = await sourceLock.query(
        "SELECT pg_backend_pid() AS pid FROM occ.credential_sources WHERE id=$1 FOR UPDATE",
        [sourceId],
      );
      let completed = false;
      pending = Promise.resolve(
        inject("PATCH", `${base}/agents/${agent.id}`, {
          configurationId,
          harnessAuth: null,
        }),
      );
      void pending.finally(() => {
        completed = true;
      });
      const observed = await waitFor(
        "Agent PATCH completion or retained-source row wait",
        async () => {
          if (completed) {
            return "completed";
          }
          const blocked = await pool.query(
            "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
            [held.rows[0].pid],
          );
          return blocked.rowCount ? "blocked" : undefined;
        },
      );
      assert.equal(observed, "completed", "retained-source metadata must not take a row lock");
      const partial = await pending;
      assert.equal(partial.statusCode, 409, partial.body);
      assert.match(partial.json().error.message, /must remain the selected Harness/i);
    } finally {
      await sourceLock.query("ROLLBACK");
      sourceLock.release();
      if (pending) {
        await Promise.allSettled([pending]);
      }
    }

    const deploymentEffects = async (selectedSourceId = sourceId, selectedAgent = agent) =>
      (
        await pool.query(
          `SELECT
          (SELECT count(*)::int FROM occ.iam_roles WHERE namespace_id=$1 AND id=$5) AS roles,
          (SELECT count(*)::int FROM occ.iam_access_bindings WHERE namespace_id=$1 AND identity_subject_id=$4 AND resource_kind='credential_source' AND resource_id=$3) AS bindings,
          (SELECT count(*)::int FROM occ.audit_events WHERE namespace_id=$1 AND resource_kind='credential_source' AND resource_id=$3 AND action='openclaw.iam.access_bindings.create' AND details->>'reason'='agent_deploy' AND details->>'agentId'=$2) AS grant_audits,
          (SELECT count(*)::int FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2) AS revisions,
          (SELECT count(*)::int FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND revision_id IS NOT NULL) AS work`,
          [
            namespaceId,
            selectedAgent.id,
            selectedSourceId,
            selectedAgent.servicePrincipalId,
            `role_${namespaceId}_agent_credential_source_operate`,
          ],
        )
      ).rows[0];
    const noDeploymentEffects = {
      roles: 0,
      bindings: 0,
      grant_audits: 0,
      revisions: 0,
      work: 0,
    };
    assert.deepEqual(await deploymentEffects(), noDeploymentEffects);

    // A deployer who loses exact source authority is denied before the staged-delivery refusal.
    assert.equal(
      (await inject("DELETE", `${base}/iam/access-bindings/${authorGrant.json().data.id}`))
        .statusCode,
      204,
    );
    const deniedDeploy = await memberRequest("POST", `${base}/agents/${agent.id}/deploy`, {});
    assert.equal(deniedDeploy.statusCode, 403, deniedDeploy.body);
    // The administrator's deploy must grant the previously ungranted Agent principal to reach
    // the delivery refusal. That same transaction must roll back its Role, binding, and audit.
    const authorizedDeploy = await inject("POST", `${base}/agents/${agent.id}/deploy`, {});
    assert.equal(authorizedDeploy.statusCode, 409, authorizedDeploy.body);
    assert.equal(
      authorizedDeploy.json().error.message,
      "The selected Sandbox and Credential Proxy have no qualified staged credential enforcement.",
    );
    assert.deepEqual(await deploymentEffects(), noDeploymentEffects);

    const values = createHarnessConfiguration("openclaw", "gpt-4.1");
    const unknownModel = "unknown/gpt-4.1";
    const unknown = await inject("POST", `${base}/configurations`, {
      kind: "agent",
      values: {
        ...values,
        agents: {
          ...values.agents,
          defaults: {
            ...values.agents.defaults,
            model: unknownModel,
            models: { [unknownModel]: { agentRuntime: { id: "openclaw" } } },
          },
        },
        // Keep the approved OpenAI route present. Configuration validation forbids an
        // unselected catalog row, so only that row is removed from the retained route.
        models: {
          providers: { openai: { ...values.models.providers.openai, models: [] } },
        },
      },
    });

    // A selected OpenAI model still cannot send its credential to a different valid HTTPS
    // endpoint. This reaches the production composition's approved destination check.
    const hostileEndpoint = await inject("POST", `${base}/configurations`, {
      kind: "agent",
      values: {
        ...values,
        models: {
          ...values.models,
          providers: {
            ...values.models.providers,
            openai: {
              ...values.models.providers.openai,
              baseUrl: "https://unapproved.example.test/v1",
            },
          },
        },
      },
    });

    // Explicitly dropping both bindings remains possible when the previously selected owner is unavailable.
    const replacement = new OCCTokenServiceDriver(
      "replacement-owner",
      controller.installation.id,
      driver.privateSecrets,
      instanceId,
      state,
    );
    controller.registerDriver(replacement);
    controller.selectDriver("token_service", replacement.id);
    const detached = await inject("PATCH", `${base}/agents/${agent.id}`, {
      configurationId,
      harnessAuth: null,
      credentialSources: [],
    });
    assert.equal(detached.statusCode, 200, detached.body);
    controller.selectDriver("token_service", owner.id);
    const metadata = await pool.query(
      "SELECT to_jsonb(s)::text AS metadata FROM occ.credential_sources AS s WHERE s.id=$1",
      [sourceId],
    );
    assert.equal(metadata.rowCount, 1);
    // A failed owner removal leaves the admitted Source deleting. New IAM grants must
    // not target that Source while an authorized retry can still finish retirement.
    controlledStoreFailure = new Error("Controlled retirement failure");
    const retirementFailed = remember(await inject("DELETE", sourcePath));
    assert.equal(retirementFailed.statusCode, 503, retirementFailed.body);
    assert.equal((await inject("GET", sourcePath)).json().data.state, "deleting");
    const sourceBindingCount = async () =>
      (
        await pool.query(
          "SELECT count(*)::int AS count FROM occ.iam_access_bindings WHERE namespace_id=$1 AND resource_kind='credential_source' AND resource_id=$2",
          [namespaceId, sourceId],
        )
      ).rows[0].count as number;
    const bindingsBeforeRejectedGrant = await sourceBindingCount();
    const grantWhileDeleting = await grantSource(authorId);
    assert.equal(grantWhileDeleting.statusCode, 400, grantWhileDeleting.body);
    assert.equal(grantWhileDeleting.json().error.code, "INVALID_REQUEST");
    assert.equal(await sourceBindingCount(), bindingsBeforeRejectedGrant);
    const actualBindingsRemoved = (
      await pool.query(
        `SELECT id FROM occ.iam_access_bindings WHERE namespace_id=$1
           AND resource_kind='credential_source' AND resource_id=$2 ORDER BY id`,
        [namespaceId, sourceId],
      )
    ).rows;
    const retired = remember(await inject("DELETE", sourcePath));
    assert.equal(retired.statusCode, 204, retired.body);
    const deletionAudit = (
      await pool.query(
        "SELECT details->'removedAccessBindings' AS removed FROM occ.audit_events WHERE action='openclaw.credential_sources.delete' AND resource_id=$1 AND outcome='success'",
        [sourceId],
      )
    ).rows[0];
    assert.deepEqual(
      deletionAudit.removed.map((binding: { id: string }) => binding.id).sort(),
      actualBindingsRemoved.map((binding) => binding.id),
    );
    assert.ok(
      deletionAudit.removed.every(
        (binding: { resourceKind: string; resourceId: string }) =>
          binding.resourceKind === "credential_source" && binding.resourceId === sourceId,
      ),
    );
    // Once retirement removes the Source, a retry must report absence without selecting a legacy owner.
    const retried = remember(await inject("DELETE", sourcePath));
    assert.equal(retried.statusCode, 404, retried.body);
    assert.equal(retried.json().error.code, "NOT_FOUND");
    assert.equal((await inject("GET", sourcePath)).statusCode, 404);
    assert.deepEqual((await inject("GET", `${base}/credential-sources`)).json().data, []);
    assert.equal(await sourceBlocker(), undefined);
    await assert.rejects(resolve, ResourceStateConflictError);

    const mutations = await pool.query(
      `SELECT action,outcome,actor_id FROM occ.audit_events
       WHERE resource_id=$1 AND kind='mutation' AND outcome='success'`,
      [sourceId],
    );
    for (const [action, actorId] of [
      ["openclaw.credential_sources.create", principal.id],
      ["openclaw.credential_sources.update", authorId],
      ["openclaw.credential_sources.delete", principal.id],
    ]) {
      assert.ok(mutations.rows.some((row) => row.action === action && row.actor_id === actorId));
    }
    assert.ok(logs.length > 0, "the actual API logger must have emitted records");
    const requestAudit = await pool.query(
      "SELECT count(*)::int AS count FROM occ.audit_events WHERE namespace_id=$1 AND action='openclaw.api.request.result'",
      [namespaceId],
    );
    assert.ok(requestAudit.rows[0].count > 0, "durable HTTP request audit must be enabled");
    // Production composition must admit the actual selected Sandbox and native delivery Proxy,
    // rather than relying on a test-supplied qualification callback.
    const grant = {
      id: "model-egress",
      binary: "/app/bin/model-client",
      host: "api.openai.com",
      ports: [{ from: 443, to: 443 }],
    };
    const ambiguousGrant = { ...grant, id: "alternate-model-egress", binary: "/usr/bin/other" };
    const codexGrant = { ...grant, id: "codex-model-egress", binary: OPEN_SHELL_CODEX_BINARIES[0] };
    const wildcardGrant = { ...codexGrant, id: "wildcard-model-egress", host: "*.openai.com" };
    const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.0");
    assert.ok(slack);
    const slackGrant = {
      id: "slack",
      binary: slack.binaryPath,
      host: slack.endpoint.host,
      ports: grant.ports,
    };
    const installation = {
      ...buildSandboxInstallation(),
      sandboxNetworkPolicyCeiling: [
        { ...grant, id: "openclaw-model", binary: "/usr/local/bin/node" },
        grant,
        ambiguousGrant,
        codexGrant,
        wildcardGrant,
        slackGrant,
      ],
      runtime: { nativeWorkerSupport: "custom-image" },
    };
    const baseline = installation.drivers.sandbox.configuration.policy.networkPolicies[0]!;
    baseline.name = "baseline";
    baseline.endpoints[0]!.host = "baseline.example.test";
    // Substitute the Kubernetes SDK transport only. The selected Compute still performs its
    // real Namespace, workload, Secret ownership, and runtime-credential admission operations.
    const kubernetesNamespace = core.addNamespace(namespaceId);
    const namespaceObject = core.namespaces.get(kubernetesNamespace);
    assert.ok(namespaceObject);
    Object.assign(namespaceObject, {
      apiVersion: "v1",
      kind: "Namespace",
    });
    // The native transport is controlled. Real Source routes, PostgreSQL, TokenService,
    // the selected OpenShell Proxy, and its production gRPC client remain in the path.
    const nativeTransport = await controlledRetirementTransport(
      t,
      namespaceId,
      kubernetesNamespace,
    );
    const runtime = await loadSelectedOpenShellAgentInstallation(t, {
      installation,
      computeId: controller.selectedDriver("compute").id,
      tokenServiceId: "occ",
      core,
      gatewayClient: nativeTransport.client,
    });
    const admissionClients = Reflect.get(runtime.computeDriver, "apiClients");
    const credentialDeliveryRegistration = runtime.credentialDeliveryRegistration;
    assert.ok(credentialDeliveryRegistration);
    const sandbox = credentialDeliveryRegistration.require("sandbox");
    const proxy = credentialDeliveryRegistration.require("credential_proxy_delivery");
    assert.ok(proxy instanceof OpenShellCredentialProxyDriver);
    assert.equal(sandbox, runtime.sandboxDriver);
    const credentialSourceDelivery = credentialSourceDeliveryBinding(runtime);
    assert.ok(credentialSourceDelivery);
    function selectedController(drivers: typeof runtime, tokenServiceId?: string) {
      const selected = new OpenClawController(controller.installation, {
        state,
        ...installationControllerOptions(drivers.installation),
        credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
        ...(tokenServiceId !== undefined && {
          gatewayStartupSourceDelivery: gatewayStartupSourceDelivery({
            ...drivers,
            installation: {
              ...drivers.installation,
              drivers: {
                ...drivers.installation.drivers,
                token_service: {
                  ...drivers.installation.drivers.token_service!,
                  id: tokenServiceId,
                },
              },
            },
          }),
        }),
        namespaceLifecycleBindings: drivers.namespaceLifecycleBindings,
        backends: drivers.installation.backend,
        recordOperations: true,
      });
      for (const capability of ["iam", "configuration", "secret"] as const) {
        const driver = controller.selectedDriver(capability);
        selected.registerDriver(driver);
        selected.selectDriver(capability, driver.id);
      }
      selected.registerDriver(drivers.computeDriver);
      selected.selectDriver("compute", drivers.computeDriver.id);
      installSelectedSandboxDrivers(selected, drivers);
      return selected;
    }
    const nativeController = selectedController(runtime, owner.id);
    nativeController.registerDriver(owner);
    nativeController.selectDriver("token_service", owner.id);
    assert.equal(
      await nativeController.activateTokenServiceInstance(owner.id, storeIdentity),
      instanceId,
    );
    assert.equal(nativeController.selectedDriver("credential_proxy_delivery"), proxy);
    const pluginDriver = new OCCPluginDriver();
    nativeController.installPluginDrivers([pluginDriver]);
    const nativeApp = createApp(nativeController);

    const nativeMaterial = randomUUID();
    material.push(nativeMaterial);
    const enrolledNative = remember(
      await inject(
        "POST",
        `${base}/credential-sources`,
        {
          name: "Production admission source",
          type: "static",
          config: { provider_preset: "openai" },
          secret: nativeMaterial,
        },
        nativeApp,
      ),
    );
    assert.equal(enrolledNative.statusCode, 201, enrolledNative.body);
    const nativeSource = enrolledNative.json().data;

    // Guided provisioning cannot supply the network grants that staged delivery requires.
    // Exact Source authorization must still precede that refusal, and neither request may queue work or create resources.
    const guidedConfigurationDriver = createTestConfigurationDriver({
      id: "guided-source-configuration",
      exact: true,
    });
    nativeController.registerDriver(guidedConfigurationDriver);
    const originalConfigurationDriver = nativeController.selectedDriver("configuration");
    nativeController.selectDriver("configuration", guidedConfigurationDriver.id);
    const guidedRoleId = `role-${randomUUID()}`;
    const guidedBindingId = `binding-${randomUUID()}`;
    await pool.query("INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)", [
      guidedRoleId,
      "Guided Agent requester",
      JSON.stringify([
        { action: "administer", resourceKind: "installation" },
        { action: "create", resourceKind: "configuration" },
      ]),
    ]);
    await pool.query(
      "INSERT INTO occ.iam_access_bindings (id,identity_subject_id,role_id) VALUES ($1,$2,$3)",
      [guidedBindingId, authorId, guidedRoleId],
    );
    const guidedEffects = async () =>
      (
        await pool.query(
          `SELECT
           (SELECT count(*)::int FROM occ.agent_provisioning_work WHERE namespace_id=$1) AS provisioning,
           (SELECT count(*)::int FROM occ.controller_work WHERE namespace_id=$1) AS work,
           (SELECT count(*)::int FROM occ.agents WHERE namespace_id=$1) AS agents,
           (SELECT count(*)::int FROM occ.configurations WHERE namespace_id=$1) AS configurations`,
          [namespaceId],
        )
      ).rows[0];
    const effectsBeforeGuided = await guidedEffects();
    const { agents, models } = createHarnessConfiguration("openclaw", "gpt-4.1");
    const guidedRequest = {
      requestId: `req_${randomUUID()}`,
      name: `Guided staged source ${randomUUID()}`,
      executionMode: "dedicated",
      configuration: { kind: "agent", values: { agents, models } },
      harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
    };
    try {
      const iam = nativeController.selectedDriver("iam");
      for (const [action, resource] of [
        ["create", { kind: "agent", namespaceId, id: namespaceId }],
        ["create", { kind: "configuration", namespaceId, id: namespaceId }],
        ["administer", { kind: "installation", id: nativeController.installation.id }],
      ] as const) {
        assert.equal(
          (await iam.authorize({ principalId: authorId, action, resource })).allowed,
          true,
          `${action} ${resource.kind} must be allowed`,
        );
      }
      assert.equal(
        (
          await iam.authorize({
            principalId: authorId,
            action: "operate",
            resource: { kind: "credential_source", namespaceId, id: nativeSource.id },
          })
        ).allowed,
        false,
      );
      const deniedGuided = await memberRequest(
        "POST",
        `${base}/agents/provision`,
        guidedRequest,
        nativeApp,
      );
      assert.equal(deniedGuided.statusCode, 403, deniedGuided.body);
      const refusedGuided = await inject(
        "POST",
        `${base}/agents/provision`,
        guidedRequest,
        nativeApp,
      );
      assert.equal(refusedGuided.statusCode, 409, refusedGuided.body);
      assert.equal(refusedGuided.json().error.code, "RESOURCE_CONFLICT");
      assert.match(refusedGuided.json().error.message, /guided.*managed credential source/i);
      assert.deepEqual(await guidedEffects(), effectsBeforeGuided);
    } finally {
      nativeController.selectDriver("configuration", originalConfigurationDriver.id);
      await pool.query("DELETE FROM occ.iam_access_bindings WHERE id=$1", [guidedBindingId]);
      await pool.query("DELETE FROM occ.iam_roles WHERE id=$1", [guidedRoleId]);
    }
    const providerlessMaterial = randomUUID();
    material.push(providerlessMaterial);
    const providerless = remember(
      await inject(
        "POST",
        `${base}/credential-sources`,
        {
          name: "Source without a provider preset",
          type: "static",
          secret: providerlessMaterial,
        },
        nativeApp,
      ),
    );
    assert.equal(providerless.statusCode, 201, providerless.body);
    const providerlessId = providerless.json().data.id;
    const dedicated = await inject(
      "POST",
      `${base}/agents`,
      {
        name: `Native saved grant ${randomUUID()}`,
        configurationId,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: providerlessId },
        credentialSources: [{ sourceId: providerlessId }],
      },
      nativeApp,
    );
    assert.equal(dedicated.statusCode, 201, dedicated.body);
    const dedicatedAgent = dedicated.json().data;
    const dedicatedId = dedicatedAgent.id;
    // Exact source permission cannot supply a missing provider association.
    const noPreset = await inject("POST", `${base}/agents/${dedicatedId}/deploy`, {}, nativeApp);
    assert.equal(noPreset.statusCode, 409, noPreset.body);
    assert.equal(
      noPreset.json().error.message,
      "The Harness credential source has no permitted model provider preset.",
    );
    assert.deepEqual(await deploymentEffects(providerlessId, dedicatedAgent), noDeploymentEffects);
    const selectedNative = await inject(
      "PATCH",
      `${base}/agents/${dedicatedId}`,
      {
        configurationId,
        harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
        credentialSources: [{ sourceId: nativeSource.id }],
      },
      nativeApp,
    );
    assert.equal(selectedNative.statusCode, 200, selectedNative.body);

    // Exercise model and destination refusals through the qualified Compute/Sandbox path.
    // The same transaction must roll back temporary IAM grants, revision, and queued work.
    for (const configuration of [unknown, hostileEndpoint]) {
      assert.equal(configuration.statusCode, 201, configuration.body);
      const selected = await inject(
        "PATCH",
        `${base}/agents/${dedicatedId}`,
        { configurationId: configuration.json().data.id },
        nativeApp,
      );
      assert.equal(selected.statusCode, 200, selected.body);
      const mismatch = await inject("POST", `${base}/agents/${dedicatedId}/deploy`, {}, nativeApp);
      assert.equal(mismatch.statusCode, 409, mismatch.body);
      assert.equal(
        mismatch.json().error.message,
        "The selected model has no matching approved source preset and explicit inference route.",
      );
      assert.deepEqual(
        await deploymentEffects(nativeSource.id, dedicatedAgent),
        noDeploymentEffects,
      );
    }
    const restoredConfig = await inject(
      "PATCH",
      `${base}/agents/${dedicatedId}`,
      { configurationId },
      nativeApp,
    );
    assert.equal(restoredConfig.statusCode, 200, restoredConfig.body);

    // The Google release declares its account in Agent.plugins. Submit only that selection.
    const google = managedCliInstalls.find(
      ({ packageName }) => packageName === "oce-google-workspace",
    );
    assert.ok(google);
    const googleTemplate = await inject(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Gmail Plugin access",
        mode: "static_bearer",
        destinations: [
          { method: "GET", host: "gmail.googleapis.com", port: 443, path: "/gmail/v1/users/**" },
        ],
      },
      nativeApp,
    );
    assert.equal(googleTemplate.statusCode, 201, googleTemplate.body);
    const googleTemplateId = googleTemplate.json().data.id;
    const googleMaterial = randomUUID();
    material.push(googleMaterial);
    const googleSourceResponse = remember(
      await inject(
        "POST",
        `${base}/credential-sources`,
        {
          name: "Gmail Source",
          type: "static",
          connectionTemplateId: googleTemplateId,
          secret: googleMaterial,
        },
        nativeApp,
      ),
    );
    assert.equal(googleSourceResponse.statusCode, 201, googleSourceResponse.body);
    const googleSource = googleSourceResponse.json().data;
    const pluginSelection = (sourceId: string) => ({
      [google.id]: {
        enabled: true,
        driverPolicy: {
          releaseSha256: google.releaseSha256,
          credentials: { account: sourceId },
        },
      },
    });
    const googleSelection = pluginSelection(googleSource.id);
    const updateUrl = `${base}/agents/${dedicatedId}`;
    // The member may update the Agent and operate its model Source, but lacks access to the
    // separately selected Plugin Source. The audit must identify that exact Source.
    const modelGrant = await inject(
      "POST",
      `${base}/iam/access-bindings`,
      {
        subjectKind: "identity",
        subjectId: authorId,
        roleId: sourceRole.json().data.id,
        resourceKind: "credential_source",
        resourceId: nativeSource.id,
      },
      nativeApp,
    );
    assert.equal(modelGrant.statusCode, 201, modelGrant.body);
    const deniedSelection = await memberRequest(
      "PATCH",
      updateUrl,
      { configurationId, plugins: googleSelection },
      nativeApp,
    );
    assert.equal(deniedSelection.statusCode, 403, deniedSelection.body);
    const selectionDenial = await pool.query(
      `SELECT details->'__occAuditMetadata'->'authorization' AS authorization
       FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND actor_id=$3
         AND action='openclaw.agents.update' AND kind='authorization_denial' AND outcome='denied'
         AND details->'__occAuditMetadata'->>'requestId'=$4`,
      [namespaceId, dedicatedId, authorId, deniedSelection.json().meta.requestId],
    );
    assert.deepEqual(selectionDenial.rows, [
      {
        authorization: {
          principalId: authorId,
          action: "operate",
          resource: { kind: "credential_source", namespaceId, id: googleSource.id },
        },
      },
    ]);
    // The generic Source is valid for a draft Harness. A Plugin also requires a Template.
    const missingTemplate = pluginSelection(providerlessId);
    const preflight = (plugins: typeof googleSelection) => ({
      configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-4.1") },
      executionMode: "dedicated",
      harnessAuth: { method: "api_key" },
      plugins,
    });
    const deniedPreflight = await memberRequest(
      "POST",
      `${base}/agents/validate`,
      preflight(googleSelection),
      nativeApp,
    );
    assert.equal(deniedPreflight.statusCode, 403, deniedPreflight.body);
    const refusedPreflight = await inject(
      "POST",
      `${base}/agents/validate`,
      preflight(missingTemplate),
      nativeApp,
    );
    assert.equal(refusedPreflight.statusCode, 409, refusedPreflight.body);
    assert.match(refusedPreflight.json().error.message, /Connection Template/);
    const refusedAssociation = await inject(
      "PATCH",
      updateUrl,
      { configurationId, plugins: missingTemplate },
      nativeApp,
    );
    assert.equal(refusedAssociation.statusCode, 409, refusedAssociation.body);
    assert.match(refusedAssociation.json().error.message, /Connection Template/);

    // A valid static Template cannot make its Source eligible for Google's OAuth slot.
    const refusedSlot = await inject(
      "PATCH",
      updateUrl,
      { configurationId, plugins: googleSelection },
      nativeApp,
    );
    assert.equal(refusedSlot.statusCode, 400, refusedSlot.body);
    assert.match(refusedSlot.json().error.message, /matches the reviewed credential slot/);
    const unchanged = await inject("GET", updateUrl, undefined, nativeApp);
    assert.equal(unchanged.statusCode, 200, unchanged.body);
    assert.equal(Object.hasOwn(unchanged.json().data, "plugins"), false);
    assert.deepEqual(unchanged.json().data.credentialSources, [{ sourceId: nativeSource.id }]);
    for (const id of [googleSource.id, providerlessId]) {
      assert.deepEqual(await deploymentEffects(id, dedicatedAgent), noDeploymentEffects);
    }

    assert.equal(
      (await inject("DELETE", `${base}/credential-sources/${providerlessId}`, undefined, nativeApp))
        .statusCode,
      204,
    );

    const retirementMaterial = randomUUID();
    material.push(retirementMaterial);
    const retirementSource = remember(
      await inject(
        "POST",
        `${base}/credential-sources`,
        {
          name: "Native retirement source",
          type: "static",
          config: { provider_preset: "openai" },
          secret: retirementMaterial,
        },
        nativeApp,
      ),
    );
    assert.equal(retirementSource.statusCode, 201, retirementSource.body);
    const retirementId = retirementSource.json().data.id;
    const retirementPath = `${base}/credential-sources/${retirementId}`;
    // This controlled copy represents a Proxy-owned Provider retained after a deployment.
    nativeTransport.seed(retirementId);
    const nativeReadsBeforeGuard = nativeTransport.reads;
    const boundSourcePath = `${base}/credential-sources/${nativeSource.id}`;
    const unauthorizedRetirement = remember(
      await memberRequest("DELETE", boundSourcePath, undefined, nativeApp),
    );
    assert.equal(unauthorizedRetirement.statusCode, 403, unauthorizedRetirement.body);
    const stillBound = remember(await inject("DELETE", boundSourcePath, undefined, nativeApp));
    assert.equal(stillBound.statusCode, 409, stillBound.body);
    assert.equal(nativeTransport.reads, nativeReadsBeforeGuard);

    // A native refusal must stop before TokenService mutates its authoritative custody.
    const custodyBeforeRefusal = structuredClone([...core.secrets]);
    nativeTransport.refused = true;
    const refusedRetirement = remember(
      await inject("DELETE", retirementPath, undefined, nativeApp),
    );
    assert.equal(refusedRetirement.statusCode, 503, refusedRetirement.body);
    assert.equal(
      remember(await inject("GET", retirementPath, undefined, nativeApp)).json().data.state,
      "deleting",
    );
    assert.deepEqual([...core.secrets], custodyBeforeRefusal);
    const deliveryName = openShellProviderName(retirementId);
    const readProvider = (name = deliveryName) =>
      nativeTransport.client.getProvider(kubernetesNamespace, name, AbortSignal.timeout(5_000));
    const readProfile = (name = deliveryName) =>
      nativeTransport.client.getProviderProfile(
        kubernetesNamespace,
        name,
        AbortSignal.timeout(5_000),
      );
    assert.ok(await readProvider());
    assert.ok(await readProfile());

    nativeTransport.refused = false;
    const completedRetirement = remember(
      await inject("DELETE", retirementPath, undefined, nativeApp),
    );
    assert.equal(completedRetirement.statusCode, 204, completedRetirement.body);
    assert.equal(
      remember(await inject("GET", retirementPath, undefined, nativeApp)).statusCode,
      404,
    );
    assert.equal(core.secrets.size, custodyBeforeRefusal.length - 1);
    assert.equal(await readProvider(), undefined);
    assert.equal(await readProfile(), undefined);

    // Issue a grant at the trusted post-exchange boundary. The controlled copy represents
    // delivery state retained after its Sandbox detached.
    const accessToken = randomUUID();
    const refreshToken = randomUUID();
    material.push(accessToken, refreshToken);
    const oauth = await owner.createSource(
      {
        type: "oauth2-refresh-token",
        namespaceId,
        name: "Native OAuth retirement source",
        consent: {
          kind: "builtin_codex",
          ownerPrincipalId: principal.id,
          account: { accountId: "retirement-account", planType: "plus", isFedramp: false },
        },
        grant: {
          accessToken,
          refreshToken,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          requestedScopes: ["openid"],
          grantedScopes: ["openid"],
        },
      },
      AbortSignal.timeout(5_000),
    );
    const oauthPath = `${base}/credential-sources/${oauth.id}`;
    const oauthDeliveryName = openShellProviderName(oauth.id);
    const readCustody = () =>
      state.read((view) => view.oauthCredentials.findTokenCustody(namespaceId, oauth.id));
    const custody = await readCustody();
    assert.ok(custody);
    const storedGrant = await privateStore.withValue(custody.secret, async (value) => value);
    nativeTransport.seed(oauth.id);

    nativeTransport.refused = true;
    const refusedOAuthRetirement = remember(
      await inject("DELETE", oauthPath, undefined, nativeApp),
    );
    assert.equal(refusedOAuthRetirement.statusCode, 503, refusedOAuthRetirement.body);
    const retiringOAuth = remember(await inject("GET", oauthPath, undefined, nativeApp));
    assert.equal(retiringOAuth.statusCode, 200, retiringOAuth.body);
    assert.equal(retiringOAuth.json().data.state, "deleting");
    assert.equal(retiringOAuth.json().data.consent.revocationRequestedBy, principal.id);
    assert.equal(retiringOAuth.json().data.consent.revokedAt, undefined);
    assert.deepEqual(await readCustody(), custody);
    assert.equal(
      await privateStore.withValue(custody.secret, async (value) => value === storedGrant),
      true,
    );
    assert.ok(await readProvider(oauthDeliveryName));
    assert.ok(await readProfile(oauthDeliveryName));

    nativeTransport.refused = false;
    const completedOAuthRetirement = remember(
      await inject("DELETE", oauthPath, undefined, nativeApp),
    );
    assert.equal(completedOAuthRetirement.statusCode, 204, completedOAuthRetirement.body);
    assert.equal(await readProvider(oauthDeliveryName), undefined);
    assert.equal(await readProfile(oauthDeliveryName), undefined);
    assert.equal(remember(await inject("GET", oauthPath, undefined, nativeApp)).statusCode, 404);
    assert.equal(await readCustody(), undefined);
    await assert.rejects(
      privateStore.withValue(custody.secret, async () => true),
      {
        message: "The Kubernetes Secret backend is unavailable.",
      },
    );

    const networking = `${base}/agents/${dedicatedId}/sandbox-policy/networking`;
    const editing = await inject("PATCH", `${networking}/editing`, { enabled: true }, nativeApp);
    assert.equal(editing.statusCode, 200, editing.body);
    const savedGrant = await inject(
      "PUT",
      networking,
      { expectedVersion: 1, additions: [grant, ambiguousGrant] },
      nativeApp,
    );
    assert.equal(savedGrant.statusCode, 200, savedGrant.body);
    const persistedPolicy = await pool.query(
      "SELECT document->'additions' AS additions FROM occ.sandbox_policies WHERE namespace_id=$1 AND agent_id=$2",
      [namespaceId, dedicatedId],
    );
    assert.deepEqual(persistedPolicy.rows[0]?.additions, [grant, ambiguousGrant]);
    const refusedGrant = await inject(
      "POST",
      `${base}/agents/${dedicatedId}/deploy`,
      {},
      nativeApp,
    );
    assert.equal(refusedGrant.statusCode, 409, refusedGrant.body);
    assert.equal(
      refusedGrant.json().error.message,
      "The staged model credential needs one exact, unambiguous network grant for its approved inference route.",
      refusedGrant.body,
    );
    assert.deepEqual(await deploymentEffects(nativeSource.id, dedicatedAgent), noDeploymentEffects);
    const clearAmbiguousGrants = await inject(
      "PUT",
      networking,
      { expectedVersion: 2, additions: [] },
      nativeApp,
    );
    assert.equal(clearAmbiguousGrants.statusCode, 200, clearAmbiguousGrants.body);
    const admitted = await inject("POST", `${base}/agents/${dedicatedId}/deploy`, {}, nativeApp);
    assert.equal(admitted.statusCode, 202, admitted.body);
    const admittedRevision = admitted.json().data;
    const expectedSources = [{ sourceId: nativeSource.id }];
    assert.deepEqual(admittedRevision.credentialSources, expectedSources);
    const publicRevision = await inject(
      "GET",
      `${base}/agents/${dedicatedId}/revisions/${admittedRevision.id}`,
      undefined,
      nativeApp,
    );
    assert.equal(publicRevision.statusCode, 200, publicRevision.body);
    assert.deepEqual(publicRevision.json().data.credentialSources, expectedSources);
    const revision = await nativeController.transact((unit) =>
      unit.revisions.findRevision(namespaceId, dedicatedId, admittedRevision.id),
    );
    assert.equal(revision?.executionAdmission.version, 8);
    assert.deepEqual(revision?.credentialDeployment?.injectionPolicies, [
      {
        bindingRef: "model",
        allowedRequests: [
          {
            binary: "/usr/local/bin/node",
            host: grant.host,
            ports: grant.ports,
            requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
          },
        ],
      },
    ]);

    assert.deepEqual(
      revision?.credentialDeployment?.networkAccessPolicy.allowed,
      revision?.credentialDeployment?.injectionPolicies[0]?.allowedRequests,
    );
    assert.ok(revision);
    // Exercise the PostgreSQL CHECK separately with a candidate mixed policy. Only the
    // model revision above passed deployment admission. No Plugin revision is saved here.
    const storedSpec = (
      await pool.query("SELECT admitted_spec FROM occ.agent_revisions WHERE id=$1", [revision.id])
    ).rows[0].admitted_spec;
    const mixedSpec = structuredClone(storedSpec);
    const pluginRequest = {
      binary: google.binaryPath,
      host: "gmail.googleapis.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path: "/gmail/v1/users/**" },
    };
    const pluginBinding = {
      bindingRef: "plugin-structural-check",
      sourceRef: { kind: "credential_source", namespaceId, id: googleSource.id },
      consumer: {
        kind: "plugin",
        pluginId: google.id,
        requirement: "account",
        connection: "default",
      },
      projection: {
        environment: "GOG_ACCESS_TOKEN",
        presentation: "bearer",
      },
    };
    mixedSpec.plugins = {
      driver: { id: pluginDriver.id, implementation: pluginDriver.implementation },
      plugins: googleSelection,
    };
    mixedSpec.credential_sources.push({
      sourceId: googleSource.id,
      sourceType: "static",
      tokenServiceInstanceId: instanceId,
      connectionTemplate: { id: googleTemplateId, version: 1 },
    });
    mixedSpec.credential_deployment.networkAccessPolicy.allowed.push(pluginRequest);
    mixedSpec.credential_deployment.bindings.push(pluginBinding);
    mixedSpec.credential_deployment.injectionPolicies.push({
      bindingRef: pluginBinding.bindingRef,
      allowedRequests: [pluginRequest],
    });
    const structurallyValid = async (spec: unknown) =>
      (
        await pool.query(
          "SELECT occ.standalone_credential_deployment_is_valid($1::jsonb,$2) AS valid",
          [JSON.stringify(spec), namespaceId],
        )
      ).rows[0].valid;
    assert.equal(
      await structurallyValid(mixedSpec),
      true,
      "a mixed policy preserves the exact model/Harness linkage",
    );
    const missingReceipt = structuredClone(mixedSpec);
    delete missingReceipt.credential_sources[1].connectionTemplate;
    assert.equal(
      await structurallyValid(missingReceipt),
      false,
      "a Plugin binding requires its admitted Template version",
    );
    const missingModel = structuredClone(mixedSpec);
    missingModel.credential_deployment.bindings.shift();
    missingModel.credential_deployment.injectionPolicies.shift();
    missingModel.credential_sources.shift();
    assert.equal(
      await structurallyValid(missingModel),
      false,
      "managed Harness auth requires its model binding",
    );
    const numericRef = structuredClone(mixedSpec);
    numericRef.credential_deployment.bindings[1].bindingRef = "1";
    numericRef.credential_deployment.injectionPolicies[1].bindingRef = 1;
    assert.equal(
      await structurallyValid(numericRef),
      false,
      "an injection bindingRef must be a JSON string",
    );
    const missingSelector = structuredClone(mixedSpec);
    delete missingSelector.credential_deployment.networkAccessPolicy.allowed.at(-1).requestPolicy;
    delete missingSelector.credential_deployment.injectionPolicies[1].allowedRequests[0]
      .requestPolicy;
    // The network grant covers the whole destination, but injecting a Plugin credential
    // still requires a request selector.
    const requestShape = await pool.query(
      "SELECT occ.deployment_request_matches_have_valid_shape($1::jsonb) AS network, occ.deployment_request_matches_have_valid_shape($2::jsonb) AS injection",
      [
        JSON.stringify(missingSelector.credential_deployment.networkAccessPolicy.allowed),
        JSON.stringify(missingSelector.credential_deployment.injectionPolicies[1].allowedRequests),
      ],
    );
    assert.deepEqual(requestShape.rows[0], { network: true, injection: true });
    assert.equal(
      await structurallyValid(missingSelector),
      false,
      "a Plugin credential injection requires a request selector",
    );
    const duplicatePluginConsumer = structuredClone(mixedSpec);
    duplicatePluginConsumer.credential_deployment.bindings.push({
      ...pluginBinding,
      bindingRef: "duplicate",
      projection: { environment: "OTHER_TOKEN", presentation: "bearer" },
    });
    duplicatePluginConsumer.credential_deployment.injectionPolicies.push({
      bindingRef: "duplicate",
      allowedRequests: [pluginRequest],
    });
    assert.equal(
      await structurallyValid(duplicatePluginConsumer),
      false,
      "Plugin consumer keys must be unique",
    );

    // Console's standard Codex Configuration deliberately keeps its Gateway provider on
    // loopback. Admission must approve the Compute-owned upstream without widening the Source.
    const codexValues = createHarnessConfiguration("codex", "gpt-4.1");
    const codexConfiguration = await inject(
      "POST",
      `${base}/configurations`,
      { kind: "agent", values: codexValues },
      nativeApp,
    );
    assert.equal(codexConfiguration.statusCode, 201, codexConfiguration.body);
    const codexResponse = await inject(
      "POST",
      `${base}/agents`,
      {
        name: `Native Codex ${randomUUID()}`,
        configurationId: codexConfiguration.json().data.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
        credentialSources: [{ sourceId: nativeSource.id }],
      },
      nativeApp,
    );
    assert.equal(codexResponse.statusCode, 201, codexResponse.body);
    const codexAgent = codexResponse.json().data;
    const codexNetworking = `${base}/agents/${codexAgent.id}/sandbox-policy/networking`;
    assert.equal(
      (await inject("PATCH", `${codexNetworking}/editing`, { enabled: true }, nativeApp))
        .statusCode,
      200,
    );
    // The editor may save this grant because it is in the Installation ceiling, but it must
    // not become a Codex credential recipient merely because its host and port match.
    const arbitraryPolicy = await inject(
      "PUT",
      codexNetworking,
      { expectedVersion: 1, additions: [grant] },
      nativeApp,
    );
    assert.equal(arbitraryPolicy.statusCode, 200, arbitraryPolicy.body);
    const codexDeploymentBeforeRefusal = await deploymentEffects(nativeSource.id, codexAgent);
    const arbitraryExecutable = await inject(
      "POST",
      `${base}/agents/${codexAgent.id}/deploy`,
      {},
      nativeApp,
    );
    assert.equal(arbitraryExecutable.statusCode, 409, arbitraryExecutable.body);
    assert.equal(
      arbitraryExecutable.json().error.message,
      "The staged model credential needs one exact, unambiguous network grant for its approved inference route.",
    );
    assert.deepEqual(
      await deploymentEffects(nativeSource.id, codexAgent),
      codexDeploymentBeforeRefusal,
    );
    // A saved wildcard on the credential recipient must not trigger an automatic exact-host grant.
    const wildcardPolicy = await inject(
      "PUT",
      codexNetworking,
      { expectedVersion: 2, additions: [wildcardGrant] },
      nativeApp,
    );
    assert.equal(wildcardPolicy.statusCode, 200, wildcardPolicy.body);
    const wildcardDeployment = await inject(
      "POST",
      `${base}/agents/${codexAgent.id}/deploy`,
      {},
      nativeApp,
    );
    assert.equal(wildcardDeployment.statusCode, 409, wildcardDeployment.body);
    assert.deepEqual(
      await deploymentEffects(nativeSource.id, codexAgent),
      codexDeploymentBeforeRefusal,
    );
    const clearedPolicy = await inject(
      "PUT",
      codexNetworking,
      { expectedVersion: 3, additions: [] },
      nativeApp,
    );
    assert.equal(clearedPolicy.statusCode, 200, clearedPolicy.body);
    const unapprovedCodex = await inject(
      "POST",
      `${base}/agents/${codexAgent.id}/deploy`,
      {
        harnessOverrides: {
          modelProvider: {
            protocol: "openai-responses",
            baseUrl: "https://unapproved.example.test/v1",
          },
        },
      },
      nativeApp,
    );
    assert.equal(unapprovedCodex.statusCode, 409, unapprovedCodex.body);
    assert.deepEqual(
      await deploymentEffects(nativeSource.id, codexAgent),
      codexDeploymentBeforeRefusal,
    );
    const codexAdmitted = await inject(
      "POST",
      `${base}/agents/${codexAgent.id}/deploy`,
      {},
      nativeApp,
    );
    assert.equal(codexAdmitted.statusCode, 202, codexAdmitted.body);
    const codexRevision = await nativeController.transact((unit) =>
      unit.revisions.findRevision(namespaceId, codexAgent.id, codexAdmitted.json().data.id),
    );
    const savedCodexConfiguration = codexRevision?.configuration as typeof codexValues | undefined;
    const savedCodexUpstream = codexRevision?.harness.configuration?.modelProvider as
      { baseUrl?: string } | undefined;
    assert.equal(savedCodexConfiguration?.agents.defaults.model, "codex/gpt-4.1");
    assert.equal(savedCodexConfiguration?.models.providers.codex?.baseUrl, "http://127.0.0.1:9");
    assert.equal(savedCodexUpstream?.baseUrl, "https://api.openai.com/v1");
    assert.deepEqual(codexRevision?.credentialDeployment?.bindings[0]?.consumer, {
      kind: "model",
      providerId: "codex",
    });
    assert.deepEqual(codexRevision?.credentialDeployment?.injectionPolicies, [
      {
        bindingRef: "model",
        allowedRequests: [
          {
            binary: codexGrant.binary,
            host: codexGrant.host,
            ports: codexGrant.ports,
            requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
          },
        ],
      },
    ]);

    assert.deepEqual(
      codexRevision?.credentialDeployment?.networkAccessPolicy.allowed,
      codexRevision?.credentialDeployment?.injectionPolicies[0]?.allowedRequests,
    );

    const searchableCodexResponse = await inject(
      "POST",
      `${base}/agents`,
      {
        name: `Native Codex search ${randomUUID()}`,
        configurationId: codexConfiguration.json().data.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
        credentialSources: [{ sourceId: nativeSource.id }],
      },
      nativeApp,
    );
    assert.equal(searchableCodexResponse.statusCode, 201, searchableCodexResponse.body);
    const searchableCodexId = searchableCodexResponse.json().data.id;
    const firstDeploy = `${base}/agents/${searchableCodexId}/deploy-first`;
    const intent = {
      key: "codex-search-source",
      expectedConfigurationId: codexConfiguration.json().data.id,
      expectedGeneration: codexConfiguration.json().data.generation,
    };
    const modelProvider = {
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      supportsStandaloneWebSearch: true,
    };
    const submitFirst = (provider: typeof modelProvider) =>
      inject(
        "POST",
        firstDeploy,
        { ...intent, harnessOverrides: { modelProvider: provider } },
        nativeApp,
      );
    const searchableCodex = await submitFirst(modelProvider);
    assert.equal(searchableCodex.statusCode, 202, searchableCodex.body);
    const { revisionId: searchId } = searchableCodex.json().data;
    const replay = await submitFirst({ ...modelProvider, baseUrl: modelProvider.baseUrl + "/" });
    assert.equal(replay.statusCode, 202, replay.body);
    assert.equal(replay.json().data.revisionId, searchId);
    const conflict = await submitFirst({ ...modelProvider, supportsStandaloneWebSearch: false });
    assert.equal(conflict.statusCode, 409, conflict.body);
    const recoveryPath = `${firstDeploy}/${intent.key}/${intent.expectedConfigurationId}/${intent.expectedGeneration}?harnessOverrides=${encodeURIComponent(JSON.stringify({ modelProvider }))}`;
    const receipt = await inject("GET", recoveryPath, undefined, nativeApp);
    assert.equal(receipt.statusCode, 200, receipt.body);
    assert.equal(receipt.json().data.revisionId, searchId);
    const searchableRevision = await nativeController.transact((unit) =>
      unit.revisions.findRevision(namespaceId, searchableCodexId, searchId),
    );
    assert.equal(
      (
        searchableRevision?.harness.configuration?.modelProvider as
          { supportsStandaloneWebSearch?: boolean } | undefined
      )?.supportsStandaloneWebSearch,
      true,
    );
    assert.deepEqual(searchableRevision?.credentialDeployment?.injectionPolicies, [
      {
        bindingRef: "model",
        allowedRequests: ["/v1/responses", "/v1/alpha/search"].map((path) => ({
          binary: codexGrant.binary,
          host: codexGrant.host,
          ports: codexGrant.ports,
          requestPolicy: { type: "http", method: "POST", path },
        })),
      },
    ]);

    assert.deepEqual(
      searchableRevision?.credentialDeployment?.networkAccessPolicy.allowed,
      searchableRevision?.credentialDeployment?.injectionPolicies[0]?.allowedRequests,
    );

    assert.ok(revision);
    assert.ok(codexRevision);
    // The already admitted default Codex Agent is the sibling using the same Source and Provider.
    // The following setup controls transport state; both Agents and immutable revisions are real.
    const siblingId = codexAgent.id;
    const siblingRevision = codexRevision;

    const request = async (
      method: string,
      path: string,
      body: object | undefined,
      status: number,
    ) => {
      const response = remember(await inject(method, path, body, nativeApp));
      assert.equal(response.statusCode, status, response.body);
      return status === 204 ? undefined : response.json().data;
    };
    const slackTemplate = await request(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Slack MCP",
        mode: "static_bearer",
        destinations: [{ method: "POST", ...slack.endpoint }],
      },
      201,
    );
    const slackMaterial = randomUUID();
    material.push(slackMaterial);
    const slackSource = await request(
      "POST",
      `${base}/credential-sources`,
      {
        name: "Slack withdrawal Source",
        type: "static",
        connectionTemplateId: slackTemplate.id,
        secret: slackMaterial,
      },
      201,
    );
    const twoSourceAgent = await request(
      "POST",
      `${base}/agents`,
      {
        name: "Shared withdrawal claim",
        configurationId,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
        credentialSources: [{ sourceId: nativeSource.id }],
        plugins: {
          [slack.id]: {
            enabled: true,
            driverPolicy: {
              releaseSha256: slack.releaseSha256,
              credentials: { [slack.slotId]: slackSource.id },
              toolNames: ["slack_search_public"],
            },
          },
        },
      },
      201,
    );
    const twoSourcePath = `${base}/agents/${twoSourceAgent.id}`;
    const twoSourceNetworking = `${twoSourcePath}/sandbox-policy/networking`;
    await request("PATCH", `${twoSourceNetworking}/editing`, { enabled: true }, 200);
    await request("PUT", twoSourceNetworking, { expectedVersion: 1, additions: [grant] }, 200);
    const twoSourceDeployment = await request("POST", `${twoSourcePath}/deploy`, {}, 202);
    const twoSourceRevision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, twoSourceAgent.id, twoSourceDeployment.id),
    );
    assert.ok(twoSourceRevision?.credentialDeployment);
    assert.deepEqual(
      twoSourceRevision.credentialDeployment.bindings.map(({ sourceRef }) => sourceRef.id),
      [nativeSource.id, slackSource.id],
    );

    // Simulate an admitted deployment that reached staged delivery. The retained ConfigMap and
    // native Provider are transport state, not substitutes for withdrawal or Proxy decisions.
    const compute = runtime.computeDriver as unknown as FixtureDriver;
    const targetName = `credential-target-${digest(dedicatedId)}-rev-${digest(revision.id)}`;
    const siblingTargetName = `credential-target-${digest(siblingId)}-rev-${digest(siblingRevision.id)}`;
    const twoSourceTargetName = `credential-target-${digest(twoSourceAgent.id)}-rev-${digest(twoSourceRevision.id)}`;
    const sandboxId = "controlled-sandbox";
    const siblingSandboxId = "controlled-sibling-sandbox";
    const twoSourceSandboxId = "controlled-two-source-sandbox";
    const stopTransport = createDedicatedDeployKubernetesFixture(
      {
        namespace: kubernetesNamespace,
        gatewayName: `gateway-${digest(dedicatedId)}`,
        state: { gatewayAppliesBinding: false },
        revision,
        sandboxDriver: sandbox,
        clock: undefined,
      },
      (save) => {
        save({
          apiVersion: "v1",
          kind: "Namespace",
          metadata: namespaceObject.metadata,
          status: namespaceObject.status,
        });
        for (const [candidate, name, id] of [
          [revision, targetName, sandboxId],
          [siblingRevision, siblingTargetName, siblingSandboxId],
          [twoSourceRevision, twoSourceTargetName, twoSourceSandboxId],
        ] as const) {
          const target = compute.manifest(
            "v1",
            "ConfigMap",
            name,
            {
              namespaceId,
              agentId: candidate.agentId,
              servicePrincipalId: candidate.servicePrincipalId,
              revisionId: candidate.id,
            },
            { name: kubernetesNamespace, plane: "control" },
          );
          save({
            ...target,
            metadata: { ...target.metadata, uid: `controlled-${id}-uid`, resourceVersion: "1" },
            immutable: true,
            data: { sandboxId: id },
          });
        }
      },
    );
    const { KubernetesObjectApi } = createRequire(
      new URL("../../apps/controller/package.json", import.meta.url),
    )("@kubernetes/client-node");
    assert.ok(
      Reflect.set(
        compute,
        "apiClients",
        Promise.resolve({
          ...stopTransport.clients,
          core: {
            ...stopTransport.clients.core,
            async listNamespacedPod() {
              return { items: [] };
            },
          },
          objects: Object.assign(
            Object.create(KubernetesObjectApi.prototype),
            stopTransport.clients.objects,
            {
              async list() {
                return { items: [] };
              },
            },
          ),
          version: {
            async getCode() {
              return { gitVersion: "v1.35.0" };
            },
          },
        }),
      ),
    );
    nativeTransport.seed(nativeSource.id);
    const placedNamespace = {
      id: namespaceId,
      name: kubernetesNamespace,
      status: "ready" as const,
      createdAt: revision.createdAt,
    };
    const sandboxName = sandbox.harnessResource!({
      namespace: placedNamespace,
      revision,
    }).resourceName;
    const siblingSandboxName = sandbox.harnessResource!({
      namespace: placedNamespace,
      revision: siblingRevision,
    }).resourceName;
    nativeTransport.seedSandbox(revision, sandboxName, sandboxId);
    nativeTransport.seedSandbox(siblingRevision, siblingSandboxName, siblingSandboxId);
    // Activation is a controlled prerequisite here. Defer all admitted deployment work,
    // including the search-only admission, before starting the real withdrawal worker.
    // This test does not claim to qualify deployment itself.
    assert.ok(searchableRevision);
    for (const candidate of [revision, siblingRevision, searchableRevision, twoSourceRevision]) {
      const deferred = await pool.query(
        "UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour' WHERE namespace_id=$1 AND agent_id=$2 AND revision_id=$3 AND idempotency_key=$4 AND state='queued'",
        [namespaceId, candidate.agentId, candidate.id, `agent_revision:${candidate.id}:reconcile`],
      );
      assert.equal(deferred.rowCount, 1);
    }
    for (const candidate of [revision, siblingRevision]) {
      const active = await state.transact((unit) =>
        unit.agents.compareAndSetActiveRevision(
          namespaceId,
          candidate.agentId,
          undefined,
          candidate.id,
        ),
      );
      assert.equal(active?.activeRevisionId, candidate.id);
    }
    // The original test selected this TokenService owner directly. Give worker composition the
    // same private-store identity that production startup reads before selecting that owner.
    await privateStore.create(
      {
        installationId: controller.installation.id,
        id: `token-service-store-identity:${driver.id}`,
      },
      storeIdentity,
    );
    const custodyBeforeStop = structuredClone([...core.secrets]);
    const withdrawalPath = (id: string) =>
      `${base}/agents/${id}/credential-sources/${nativeSource.id}`;
    const deniedWithdrawal = await memberRequest(
      "POST",
      `${withdrawalPath(dedicatedId)}/withdraw`,
      undefined,
      nativeApp,
    );
    assert.equal(deniedWithdrawal.statusCode, 403, deniedWithdrawal.body);
    assert.equal(nativeTransport.actions.length, 0);
    const requested = remember(
      await inject("POST", `${withdrawalPath(dedicatedId)}/withdraw`, undefined, nativeApp),
    );
    assert.equal(requested.statusCode, 202, requested.body);
    assert.equal(requested.json().data.state, "pending");
    nativeTransport.effectivePolicyPermissive = true;
    function withCustody(drivers: typeof runtime) {
      return {
        ...drivers,
        installation: {
          ...drivers.installation,
          drivers: {
            ...drivers.installation.drivers,
            secret: { ...drivers.installation.drivers.secret, id: driver.id },
            token_service: { ...drivers.installation.drivers.token_service!, id: owner.id },
          },
        },
        secretDriver: driver,
      };
    }
    const createWorker = () =>
      createControllerWorker({
        pool: new pg.Pool({ connectionString: databaseUrl }),
        drivers: withCustody(runtime),
        pollIntervalMs: 15,
        maxAttempts: 1,
        emit() {},
      });
    const worker = createWorker();
    try {
      await worker.start();
      // The effective configuration can report admission while another rule still permits the
      // protected destination. OCC must leave withdrawal pending without detaching either Agent.
      const pending = await waitFor("a permissive effective policy attempt", async () => {
        const response = await inject(
          "GET",
          `${withdrawalPath(dedicatedId)}/withdrawal`,
          undefined,
          nativeApp,
        );
        assert.equal(response.statusCode, 200, response.body);
        const status = response.json().data;
        return status.state === "pending" && status.reason === "DEPENDENCY_UNAVAILABLE"
          ? status
          : undefined;
      });
      assert.equal(pending.completedAt, undefined);
      assert.equal(nativeTransport.actions.includes("provider-detached"), false);
      const nativeProvider = openShellProviderName(nativeSource.id);
      assert.deepEqual((nativeTransport.sandbox(sandboxName)!.spec as Wire).providers, [
        nativeProvider,
      ]);
      assert.deepEqual((nativeTransport.sandbox(siblingSandboxName)!.spec as Wire).providers, [
        nativeProvider,
      ]);
      assert.ok(
        await nativeTransport.client.getProvider(kubernetesNamespace, nativeProvider, t.signal),
      );
      nativeTransport.effectivePolicyPermissive = false;
      nativeTransport.receiptRevoked = false;
      const replayed = await inject(
        "POST",
        `${withdrawalPath(dedicatedId)}/withdraw`,
        undefined,
        nativeApp,
      );
      assert.equal(replayed.statusCode, 202, replayed.body);
      // Detach can persist before the supervisor confirms revocation. A pending receipt must
      // not complete withdrawal or retire the shared Provider; replay finishes when it is revoked.
      await waitFor("the pending detach receipt attempt to settle", async () => {
        if (!nativeTransport.actions.includes("receipt-pending-observed")) {
          return undefined;
        }
        const status = await inject(
          "GET",
          `${withdrawalPath(dedicatedId)}/withdrawal`,
          undefined,
          nativeApp,
        );
        const attempts = await pool.query(
          `SELECT state,reason_code FROM occ.controller_work
           WHERE namespace_id=$1 AND agent_id=$2 AND revision_id=$3
             AND agent_target='credentials_withdrawn' AND state='failed_permanent'
             AND reason_code='DEPENDENCY_UNAVAILABLE'`,
          [namespaceId, dedicatedId, revision.id],
        );
        return status.statusCode === 200 &&
          status.json().data.state === "pending" &&
          status.json().data.reason === "DEPENDENCY_UNAVAILABLE" &&
          attempts.rowCount === 2
          ? status.json().data
          : undefined;
      });
      assert.deepEqual((nativeTransport.sandbox(sandboxName)!.spec as Wire).providers, []);
      assert.deepEqual((nativeTransport.sandbox(siblingSandboxName)!.spec as Wire).providers, [
        nativeProvider,
      ]);
      assert.ok(
        await nativeTransport.client.getProvider(kubernetesNamespace, nativeProvider, t.signal),
      );
      nativeTransport.receiptRevoked = true;
      const confirmedReplay = await inject(
        "POST",
        `${withdrawalPath(dedicatedId)}/withdraw`,
        undefined,
        nativeApp,
      );
      assert.equal(confirmedReplay.statusCode, 202, confirmedReplay.body);
      const revoked = await waitFor("the first Agent credential withdrawal", async () => {
        const response = await inject(
          "GET",
          `${withdrawalPath(dedicatedId)}/withdrawal`,
          undefined,
          nativeApp,
        );
        assert.equal(response.statusCode, 200, response.body);
        return response.json().data.state === "revoked" ? response.json().data : undefined;
      });
      assert.equal(revoked.revisionId, revision.id);
      const sequence = ["policy-reduced", "policy-loaded", "provider-detached", "revoked-observed"];
      let previous = -1;
      for (const action of sequence) {
        const index = nativeTransport.actions.indexOf(action, previous + 1);
        assert.ok(index > previous, `${action} must follow the previous withdrawal action`);
        previous = index;
      }
      assert.ok(
        await nativeTransport.client.getProvider(kubernetesNamespace, nativeProvider, t.signal),
      );
      assert.deepEqual((nativeTransport.sandbox(siblingSandboxName)!.spec as Wire).providers, [
        nativeProvider,
      ]);
      assert.equal(
        (await inject("GET", boundSourcePath, undefined, nativeApp)).json().data.state,
        "ready",
      );
      assert.equal(
        (await inject("GET", `${base}/agents/${dedicatedId}`, undefined, nativeApp)).json().data
          .activeRevisionId,
        revision.id,
      );
      assert.equal(
        (await inject("GET", `${base}/agents/${siblingId}`, undefined, nativeApp)).json().data
          .activeRevisionId,
        siblingRevision.id,
      );
      assert.deepEqual([...core.secrets], custodyBeforeStop);

      // The final binding retires the Proxy-owned delivery copy while canonical Source custody remains.
      const siblingRequested = await inject(
        "POST",
        `${withdrawalPath(siblingId)}/withdraw`,
        undefined,
        nativeApp,
      );
      assert.equal(siblingRequested.statusCode, 202, siblingRequested.body);
      await waitFor("the final Agent credential withdrawal", async () => {
        const response = await inject(
          "GET",
          `${withdrawalPath(siblingId)}/withdrawal`,
          undefined,
          nativeApp,
        );
        return response.statusCode === 200 && response.json().data.state === "revoked"
          ? true
          : undefined;
      });
      assert.equal(
        await nativeTransport.client.getProvider(kubernetesNamespace, nativeProvider, t.signal),
        undefined,
      );
      assert.deepEqual([...core.secrets], custodyBeforeStop);
      const stopped = remember(
        await inject("POST", `${base}/agents/${dedicatedId}/stop`, undefined, nativeApp),
      );
      assert.equal(stopped.statusCode, 202, stopped.body);
      const result = await waitFor("the Agent Stop work to complete", async () => {
        const rows = await pool.query(
          "SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped' ORDER BY created_at DESC LIMIT 1",
          [namespaceId, dedicatedId],
        );
        return ["succeeded", "failed_permanent"].includes(rows.rows[0]?.state)
          ? rows.rows[0]
          : undefined;
      });
      assert.equal(result.state, "succeeded", result.reason_code);
    } finally {
      await worker.stop();
    }
    const nativeProvider = openShellProviderName(nativeSource.id);
    assert.equal(
      await nativeTransport.client.getProvider(kubernetesNamespace, nativeProvider, t.signal),
      undefined,
    );
    assert.equal(
      await nativeTransport.client.getProviderProfile(
        kubernetesNamespace,
        nativeProvider,
        t.signal,
      ),
      undefined,
    );
    assert.equal(stopTransport.objects.has(stopTransport.key("ConfigMap", targetName)), false);
    assert.deepEqual([...core.secrets], custodyBeforeStop);
    assert.equal(
      remember(
        await inject("GET", `${base}/credential-sources/${nativeSource.id}`, undefined, nativeApp),
      ).statusCode,
      200,
    );

    await t.test("Worker honors each withdrawal requester's authority at dispatch", async () => {
      const snapshot = await state.transact((unit) =>
        unit.agents.compareAndSetActiveRevision(
          namespaceId,
          twoSourceAgent.id,
          undefined,
          twoSourceRevision.id,
        ),
      );
      assert.equal(snapshot?.activeRevisionId, twoSourceRevision.id);
      const sandboxName = sandbox.harnessResource!({
        namespace: placedNamespace,
        revision: twoSourceRevision,
      }).resourceName;
      const [modelProvider, slackProvider] = twoSourceRevision.credentialDeployment!.bindings.map(
        openShellCredentialProviderName,
      );
      nativeTransport.seed(nativeSource.id, modelProvider);
      nativeTransport.seed(slackSource.id, slackProvider);
      nativeTransport.seedSandbox(twoSourceRevision, sandboxName, twoSourceSandboxId);
      const role = await request(
        "POST",
        `${base}/iam/roles`,
        {
          name: "Exact Agent operator",
          permissions: [{ action: "operate", resourceKind: "agent" }],
        },
        201,
      );
      const access = await request(
        "POST",
        `${base}/iam/access-bindings`,
        {
          subjectKind: "identity",
          subjectId: authorId,
          roleId: role.id,
          resourceKind: "agent",
          resourceId: twoSourceAgent.id,
        },
        201,
      );
      const sourcePath = (id: string) => `${twoSourcePath}/credential-sources/${id}`;
      // The authorized operator opens the claim. A second requester adds a model withdrawal
      // to that claim, then loses the only grant that allowed them to operate this Agent.
      await request("POST", `${sourcePath(slackSource.id)}/withdraw`, undefined, 202);
      const chat = await nativeController.resolveAgentChat(
        principal.id,
        twoSourceAgent.id,
        namespaceId,
      );
      assert.equal(
        chat.revision?.id,
        twoSourceRevision.id,
        "optional withdrawals must preserve chat",
      );
      const queuedModel = await memberRequest(
        "POST",
        `${sourcePath(nativeSource.id)}/withdraw`,
        undefined,
        nativeApp,
      );
      assert.equal(queuedModel.statusCode, 202, queuedModel.body);
      assert.equal(queuedModel.json().data.requestedBy, authorId);
      const { rows: claim } = await pool.query(
        `SELECT actor_id FROM occ.controller_work WHERE namespace_id=$1 AND revision_id=$2
           AND agent_target='credentials_withdrawn' AND state='queued'`,
        [namespaceId, twoSourceRevision.id],
      );
      assert.deepEqual(claim, [{ actor_id: principal.id }]);
      await request("DELETE", `${base}/iam/access-bindings/${access.id}`, undefined, 204);

      const withdrawalWorker = createWorker();
      try {
        await withdrawalWorker.start();
        await waitUntil("the shared withdrawal claim to settle", async () => {
          const slackStatus = await request(
            "GET",
            `${sourcePath(slackSource.id)}/withdrawal`,
            undefined,
            200,
          );
          const modelStatus = await request(
            "GET",
            `${sourcePath(nativeSource.id)}/withdrawal`,
            undefined,
            200,
          );
          return (
            slackStatus.state === "revoked" &&
            modelStatus.state === "pending" &&
            modelStatus.reason === "AUTHORIZATION_DENIED" &&
            !modelStatus.withdrawalInProgress
          );
        });
      } finally {
        await withdrawalWorker.stop();
      }
      const residual = nativeTransport.sandbox(sandboxName)!.spec as Wire;
      assert.deepEqual(residual.providers, [modelProvider]);
      const loaded = await nativeTransport.client.getPolicyStatus(
        {
          workspace: kubernetesNamespace,
          sandbox: sandboxName,
        },
        t.signal,
      );
      assert.equal(loaded.state, "POLICY_STATUS_LOADED");
      assert.deepEqual(
        Object.values((loaded.policy as Wire).network_policies as Record<string, Wire>)
          .flatMap(({ endpoints }) => endpoints as Wire[])
          .flatMap(({ credential_binding }) =>
            credential_binding ? [(credential_binding as Wire).provider] : [],
          ),
        [modelProvider],
      );
      assert.equal(
        (await request("GET", twoSourcePath, undefined, 200)).activeRevisionId,
        twoSourceRevision.id,
      );
      assert.deepEqual([...core.secrets], custodyBeforeStop);
      const { rows: audit } = await pool.query(
        `SELECT actor_id, outcome, details->'credentialSourceIds' AS sources FROM occ.audit_events
         WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw'`,
        [namespaceId, twoSourceAgent.id],
      );
      assert.equal(audit.length, 2);
      assert.deepEqual(
        audit.find(({ outcome }) => outcome === "success"),
        {
          outcome: "success",
          actor_id: principal.id,
          sources: [slackSource.id],
        },
      );
      assert.deepEqual(
        audit.find(({ outcome }) => outcome === "denied"),
        {
          outcome: "denied",
          actor_id: authorId,
          sources: [nativeSource.id],
        },
      );
    });

    await t.test(
      "only the approved saved Agent can deploy a whole-Agent Responses Source",
      async () => {
        async function saveAgent() {
          const saved = await inject(
            "POST",
            `${base}/agents`,
            {
              name: `Box Codex ${randomUUID()}`,
              configurationId: codexConfiguration.json().data.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
              credentialSources: [{ sourceId: nativeSource.id }],
            },
            nativeApp,
          );
          assert.equal(saved.statusCode, 201, saved.body);
          return saved.json().data;
        }
        const approved = await saveAgent();
        const other = await saveAgent();
        const options = boxSelection(kubernetesNamespace);
        const agentGrant = {
          profile: "openai-responses",
          agentId: approved.id,
          sourceId: nativeSource.id,
        };
        const staged = {
          ...installation,
          backend: [],
          sandboxNetworkPolicyCeiling: [],
          drivers: {
            ...installation.drivers,
            sandbox: {
              id: "strands-box-sandbox",
              configuration: {
                ...options,
                kubernetes: {
                  ...options.kubernetes,
                  stockLauncher: { namespace: kubernetesNamespace, agentGrants: [agentGrant] },
                },
              },
            },
          },
        };
        await assert.rejects(
          loadInstallationFile(t, { ...staged, sandboxNetworkPolicyCeiling: [codexGrant] }),
          /no additional network grants/,
        );
        const box = await loadInstallationFile(t, staged);
        assert.ok(box);
        assert.ok(Reflect.set(box.computeDriver, "apiClients", admissionClients));
        const boxed = selectedController(box);
        const boxOwner = await installTokenServiceDriver(boxed, withCustody(box), state);
        assert.ok(boxOwner);
        const boxApp = createApp(boxed);
        const before = await deploymentEffects(nativeSource.id, other);
        const refused = await inject("POST", `${base}/agents/${other.id}/deploy`, {}, boxApp);
        assert.equal(refused.statusCode, 409, refused.body);
        assert.deepEqual(await deploymentEffects(nativeSource.id, other), before);

        const approvedPath = `${base}/agents/${approved.id}`;
        // A previous installation can leave a saved selection without a Source client.
        // It could use standing approval, so Box must refuse it until explicitly removed.
        const empty = { defaultProfile: "github-repository", repositories: [] };
        await pool.query(
          "UPDATE occ.agents SET repository_access=$3::jsonb WHERE namespace_id=$1 AND id=$2",
          [
            namespaceId,
            approved.id,
            JSON.stringify({ ...empty, repositories: [{ repositoryRef: "previous-repository" }] }),
          ],
        );
        const selected = await inject("POST", `${approvedPath}/deploy`, {}, boxApp);
        assert.equal(selected.statusCode, 409, selected.body);
        const cleared = await inject(
          "PATCH",
          approvedPath,
          {
            configurationId: approved.configurationId,
            repositoryAccess: empty,
          },
          boxApp,
        );
        assert.equal(cleared.statusCode, 200, cleared.body);
        assert.deepEqual(cleared.json().data.repositoryAccess, empty);
        const deployed = await inject("POST", `${approvedPath}/deploy`, {}, boxApp);
        assert.equal(deployed.statusCode, 202, deployed.body);
        const revision = await boxed.transact((unit) =>
          unit.revisions.findRevision(namespaceId, approved.id, deployed.json().data.id),
        );
        assert.ok(revision);
        assert.deepEqual(revision.executionAdmission, { version: 8, mode: "standalone" });
        assert.equal(revision.repositoryCredentials, undefined);
        assert.deepEqual(
          revision.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind),
          ["model"],
        );
        const allowed = [
          {
            subject: "agent",
            host: "api.openai.com",
            ports: [{ from: 443, to: 443 }],
            requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
          },
        ];
        assert.deepEqual(revision.credentialDeployment?.networkAccessPolicy.allowed, allowed);
        assert.deepEqual(revision.credentialDeployment?.injectionPolicies, [
          { bindingRef: "model", allowedRequests: allowed },
        ]);
        const ref = {
          sourceRef: revision.credentialDeployment!.bindings[0]!.sourceRef,
          tokenServiceInstanceId: instanceId,
        };
        const initial = (await boxOwner.resolveCredential(ref, t.signal)).version;
        assert.ok(initial);
        const rotation = await inject(
          "PATCH",
          `${base}/credential-sources/${nativeSource.id}`,
          { secret: randomUUID() },
          boxApp,
        );
        assert.equal(rotation.statusCode, 409, rotation.body);
        assert.equal((await boxOwner.resolveCredential(ref, t.signal)).version, initial);
        // Simulate loss of the retained target after activation. Withdrawal
        // alone cannot prove that this execution retired. The real Stop path
        // must inspect the exact scope and close the pending row once.
        const deferred = await pool.query(
          "UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour' WHERE namespace_id=$1 AND agent_id=$2 AND revision_id=$3 AND idempotency_key=$4 AND state='queued'",
          [namespaceId, approved.id, revision.id, `agent_revision:${revision.id}:reconcile`],
        );
        assert.equal(deferred.rowCount, 1);
        const active = await state.transact((unit) =>
          unit.agents.compareAndSetActiveRevision(namespaceId, approved.id, undefined, revision.id),
        );
        assert.equal(active?.activeRevisionId, revision.id);
        assert.ok(Reflect.set(box.computeDriver, "apiClients", Reflect.get(compute, "apiClients")));
        const next = await inject(
          "POST",
          `${base}/credential-sources`,
          {
            name: "Replacement model",
            type: "static",
            config: { provider_preset: "openai" },
            secret: randomUUID(),
          },
          boxApp,
        );
        assert.equal(next.statusCode, 201, next.body);
        // A saved draft selects the next deployment. Maintenance still authorizes the
        // active revision before asking Compute to inspect its (here, missing) target.
        const draft = await inject(
          "PATCH",
          approvedPath,
          {
            configurationId: approved.configurationId,
            harnessAuth: { method: "credential_source", sourceId: next.json().data.id },
            credentialSources: [{ sourceId: next.json().data.id }],
          },
          boxApp,
        );
        assert.equal(draft.statusCode, 200, draft.body);
        const refusedDraft = await inject("POST", `${approvedPath}/deploy`, {}, boxApp);
        assert.equal(refusedDraft.statusCode, 409, refusedDraft.body);
        const queue = new PostgresWorkQueue(pool);
        agentGrant.sourceId = next.json().data.id;
        const changedGrant = await loadInstallationFile(t, staged);
        assert.ok(changedGrant);
        assert.ok(
          Reflect.set(changedGrant.computeDriver, "apiClients", Reflect.get(compute, "apiClients")),
        );
        for (const [index, drivers] of [box, changedGrant].entries()) {
          const maintenanceKey = `agent_revision:${revision.id}:maintenance:${index}`;
          await queue.enqueue({
            idempotencyKey: maintenanceKey,
            namespaceId,
            agentId: approved.id,
            revisionId: revision.id,
            actorId: principal.id,
          });
          const prepare = t.mock.method(drivers.computeDriver, "prepareRevision");
          const maintenanceWorker = createControllerWorker({
            pool: new pg.Pool({ connectionString: databaseUrl }),
            drivers: withCustody(drivers),
            pollIntervalMs: 15,
            maxAttempts: 1,
            emit() {},
          });
          try {
            await maintenanceWorker.start();
            await waitFor("maintenance to settle", async () => {
              const work = await queue.findWork(maintenanceKey);
              return work && work.state !== "queued" && work.state !== "claimed" ? work : undefined;
            });
            const call: (typeof prepare.mock.calls)[number] | undefined = prepare.mock.calls.find(
              ({ arguments: [saved] }) => saved.id === revision.id,
            );
            if (drivers === changedGrant) {
              assert.equal(
                call,
                undefined,
                "a grant for the draft must not authorize the serving revision",
              );
              continue;
            }
            assert.ok(call, "the serving grant must let maintenance reach Compute");
            assert.deepEqual(call.arguments[0].harnessAuth, revision.harnessAuth);
            assert.equal(call.arguments[1]?.existingHarnessOnly, true);
          } finally {
            await maintenanceWorker.stop();
            prepare.mock.restore();
          }
        }
        const selectChat = () => boxed.resolveAgentChat(principal.id, approved.id, namespaceId);
        assert.equal((await selectChat()).revision?.id, revision.id);
        const request = await inject(
          "POST",
          `${withdrawalPath(approved.id)}/withdraw`,
          undefined,
          boxApp,
        );
        assert.equal(request.statusCode, 202, request.body);
        // The Worker is offline. OCC must already deny a new model turn
        // before routing any bytes to the still-running Gateway.
        assert.equal((await selectChat()).revision, undefined);
        const denied = await inject(
          "POST",
          `/agents/${approved.id}/chat`,
          {
            messages: [{ role: "user", content: "Hello" }],
          },
          boxApp,
        );
        assert.equal(denied.statusCode, 503, denied.body);
        const worker = createControllerWorker({
          pool: new pg.Pool({ connectionString: databaseUrl }),
          drivers: withCustody(box),
          pollIntervalMs: 15,
          maxAttempts: 1,
          emit() {},
        });
        try {
          await worker.start();
          const row = () =>
            state.read((view) =>
              view.credentialSources.findCredentialWithdrawal(
                namespaceId,
                revision.id,
                nativeSource.id,
              ),
            );
          const pending = await waitFor("a retirement refusal", async () => {
            const status = await row();
            return status?.lastReason ? status : undefined;
          });
          assert.equal(pending.state, "pending");
          assert.equal(pending.lastReason, "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT");
          assert.equal(pending.completedAt, undefined);
          const stop = await inject(
            "POST",
            `${base}/agents/${approved.id}/stop`,
            undefined,
            boxApp,
          );
          assert.equal(stop.statusCode, 202, stop.body);
          await waitUntil(
            "Box withdrawal closed by confirmed Stop",
            async () => (await row())?.state === "revoked",
          );
          assert.equal((await row())?.lastReason, "WITHDRAWAL_REVISION_RETIRED");
        } finally {
          await worker.stop();
        }
        agentGrant.agentId = other.id;
        const replacement = await loadInstallationFile(t, staged);
        assert.ok(replacement);
        assert.throws(
          () => replacement.computeDriver.validateExecutionAdmission!(revision, "stored"),
          DependencyUnavailableError,
        );
        // A rollout that changed the grant too soon can still have immutable
        // workload inputs for the previous Source in its tenant.
        const retained = {
          metadata: { name: "previous-target" },
          data: { "workload.json": JSON.stringify({ stockStaged: { sourceId: nativeSource.id } }) },
        };
        assert.ok(replacement.sandboxDriver);
        Reflect.set(
          replacement.sandboxDriver,
          "observer",
          Promise.resolve({
            list: async () => ({ items: [retained] }),
          }),
        );
        const changed = selectedController(replacement);
        await installTokenServiceDriver(changed, withCustody(replacement), state);
        const changedApp = createApp(changed);
        const rotate = (id: string) =>
          inject("PATCH", `${base}/credential-sources/${id}`, { secret: randomUUID() }, changedApp);
        const stale = await rotate(nativeSource.id);
        assert.equal(stale.statusCode, 409, stale.body);
        assert.equal((await boxOwner.resolveCredential(ref, t.signal)).version, initial);
        const unrelated = await rotate(agentGrant.sourceId);
        assert.equal(unrelated.statusCode, 200, unrelated.body);
      },
    );

    await t.test(
      "stock AMD64 Strands Box admits, provisions, activates an Agent and refuses non-stock AMD64",
      async (subtest) => {
        await assert.rejects(
          loadInstallationFile(subtest, {
            ...installation,
            backend: [],
            sandboxNetworkPolicyCeiling: [],
            drivers: {
              ...installation.drivers,
              sandbox: {
                id: "strands-box-sandbox",
                configuration: boxSelection(undefined, "amd64"),
              },
            },
          }),
          (error: unknown) => {
            assert.ok(error instanceof ConfigurationValidationError);
            assert.ok(
              error.error.details.some(
                ({ path, code, message }) =>
                  path === "/kubernetes/nodeSelector" &&
                  code === "INVALID_VALUE" &&
                  message ===
                    "Select explicitly qualified ARM64 nodes, or AMD64 nodes with the stock launcher.",
              ),
            );
            return true;
          },
        );

        async function saveAgent() {
          const saved = await inject(
            "POST",
            `${base}/agents`,
            {
              name: `Box AMD64 Codex ${randomUUID()}`,
              configurationId: codexConfiguration.json().data.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
              credentialSources: [{ sourceId: nativeSource.id }],
            },
            nativeApp,
          );
          assert.equal(saved.statusCode, 201, saved.body);
          return saved.json().data;
        }
        const approved = await saveAgent();
        const unapproved = await saveAgent();
        const options = boxSelection(kubernetesNamespace, "amd64");
        const agentGrant = {
          profile: "openai-responses",
          agentId: approved.id,
          sourceId: nativeSource.id,
        };
        const stagedAmd64 = {
          ...installation,
          backend: [],
          sandboxNetworkPolicyCeiling: [],
          drivers: {
            ...installation.drivers,
            compute: {
              ...installation.drivers.compute,
              configuration: {
                ...installation.drivers.compute.configuration,
                network: {
                  ...installation.drivers.compute.configuration.network,
                  providerHarness: { mode: "namespace" as const, port: 18790 },
                },
              },
            },
            sandbox: {
              id: "strands-box-sandbox",
              configuration: {
                ...options,
                kubernetes: {
                  ...options.kubernetes,
                  stockLauncher: { namespace: kubernetesNamespace, agentGrants: [agentGrant] },
                },
              },
            },
          },
        };
        const box = await loadInstallationFile(subtest, stagedAmd64);
        assert.ok(box?.sandboxDriver);
        assert.ok(Reflect.set(box.computeDriver, "apiClients", admissionClients));
        const boxed = selectedController(box);
        const boxOwner = await installTokenServiceDriver(boxed, withCustody(box), state);
        assert.ok(boxOwner);
        const boxApp = createApp(boxed);

        const before = await deploymentEffects(nativeSource.id, unapproved);
        const refused = await inject("POST", `${base}/agents/${unapproved.id}/deploy`, {}, boxApp);
        assert.equal(refused.statusCode, 409, refused.body);
        assert.deepEqual(await deploymentEffects(nativeSource.id, unapproved), before);

        const deployed = await inject("POST", `${base}/agents/${approved.id}/deploy`, {}, boxApp);
        assert.equal(deployed.statusCode, 202, deployed.body);
        const revision = await boxed.transact((unit) =>
          unit.revisions.findRevision(namespaceId, approved.id, deployed.json().data.id),
        );
        assert.ok(revision);
        assert.deepEqual(revision.executionAdmission, { version: 8, mode: "standalone" });

        const harnessName = box.sandboxDriver.harnessResource!({
          namespace: placedNamespace,
          revision,
        }).resourceName;
        const gatewayName = `gateway-${digest(approved.id)}`;
        const podUid = randomUUID();
        const challenge = "a".repeat(64);
        const directory = await temporaryDirectory(subtest, "oce-box-amd64-");
        execFileSync(
          "openssl",
          [
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:P-256",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=" + podUid,
            "-addext",
            "basicConstraints=critical,CA:FALSE",
            "-addext",
            `subjectAltName=DNS:localhost,DNS:${harnessName}.${kubernetesNamespace}.svc,DNS:${harnessName}-status.${kubernetesNamespace}.svc`,
            "-keyout",
            `${directory}/key.pem`,
            "-out",
            `${directory}/peer.pem`,
          ],
          { stdio: "ignore" },
        );
        const tls = {
          key: readFileSync(`${directory}/key.pem`),
          cert: readFileSync(`${directory}/peer.pem`, "utf8"),
        };

        const { state: nodeState, nodeEnrollment } = createDedicatedDeployEnrollmentFixture();
        nodeState.gatewayAppliesBinding = true;
        const setupUrl = `wss://agents.example.test/namespaces/${namespaceId}/agents/${approved.id}/node`;
        nodeEnrollment.createSetup = async () => {
          nodeState.setupCalls += 1;
          return {
            setupId: "setup-amd64",
            setupCode: tlsPinnedWorkspaceSetupCode(setupUrl, Date.now() + 600_000),
            expiresAtMs: Date.now() + 600_000,
          };
        };

        const amd64Transport = createDedicatedDeployKubernetesFixture(
          {
            namespace: kubernetesNamespace,
            gatewayName,
            state: nodeState,
            revision,
            sandboxDriver: box.sandboxDriver,
            clock: undefined,
          },
          (save) => {
            save({
              apiVersion: "v1",
              kind: "Namespace",
              metadata: namespaceObject.metadata,
              status: namespaceObject.status,
            });
            for (const policy of (box.computeDriver as unknown as FixtureDriver).networkPolicies(
              { namespaceId },
              { name: kubernetesNamespace, plane: "control" },
            )) {
              save(policy);
            }
          },
        );
        const pods: KubernetesObject[] = [];
        const objectKey = (ref: KubernetesObject) =>
          amd64Transport.key(
            ref.kind!,
            ref.metadata!.name!,
            ref.metadata!.namespace ?? kubernetesNamespace,
          );
        const objects = Object.assign(Object.create(KubernetesObjectApi.prototype), {
          async read(ref: KubernetesObject) {
            const stored = amd64Transport.objects.get(objectKey(ref));
            if (!stored) {
              if (ref.kind === "Secret" && ref.metadata?.name) {
                return await core.readNamespacedSecret({
                  name: ref.metadata.name,
                  namespace: ref.metadata.namespace ?? kubernetesNamespace,
                });
              }
              throw Object.assign(new Error("not found"), { statusCode: 404, code: 404 });
            }
            const copy = structuredClone(stored);
            if (ref.kind === "NetworkPolicy" || ref.kind === "ConfigMap") {
              return ObjectSerializer.deserialize(copy, `V1${ref.kind}`);
            }
            return copy;
          },
          async create(ref: KubernetesObject) {
            const key = objectKey(ref);
            assert.equal(amd64Transport.objects.has(key), false, `duplicate ${key}`);
            const serialized =
              ref.kind === "NetworkPolicy"
                ? JSON.parse(JSON.stringify(ObjectSerializer.serialize(ref, "V1NetworkPolicy")))
                : structuredClone(ref);
            const created = {
              ...serialized,
              metadata: {
                ...serialized.metadata,
                namespace: serialized.metadata?.namespace ?? kubernetesNamespace,
                uid: randomUUID(),
                resourceVersion: "1",
              },
            };
            amd64Transport.objects.set(key, created);
            if (created.kind === "Deployment" && created.metadata.name === harnessName) {
              const rsName = `${harnessName}-rs`;
              const rsUid = randomUUID();
              const rsRef = {
                apiVersion: "apps/v1",
                kind: "ReplicaSet",
                name: rsName,
                uid: rsUid,
                controller: true,
              };
              amd64Transport.objects.set(amd64Transport.key("ReplicaSet", rsName), {
                apiVersion: "apps/v1",
                kind: "ReplicaSet",
                metadata: {
                  name: rsName,
                  namespace: kubernetesNamespace,
                  uid: rsUid,
                  ownerReferences: [
                    {
                      apiVersion: "apps/v1",
                      kind: "Deployment",
                      name: harnessName,
                      uid: created.metadata.uid,
                      controller: true,
                    },
                  ],
                },
              });
              const templateLabels =
                (created as V1Deployment).spec?.template?.metadata?.labels ?? {};
              const launcherPod = {
                apiVersion: "v1" as const,
                kind: "Pod" as const,
                metadata: {
                  name: `${harnessName}-pod`,
                  namespace: kubernetesNamespace,
                  uid: podUid,
                  labels: structuredClone(templateLabels),
                  ownerReferences: [rsRef],
                },
                status: {
                  phase: "Running" as const,
                  conditions: [{ type: "Ready", status: "True" as const }],
                  initContainerStatuses: [
                    {
                      name: "initialize-listener",
                      state: { terminated: { exitCode: 0, message: tls.cert } },
                    },
                  ],
                  containerStatuses: [
                    {
                      name: "agent",
                      restartCount: 0,
                      state: { running: { startedAt: new Date().toISOString() } },
                    },
                    {
                      name: "box-workload",
                      restartCount: 0,
                      state: { running: { startedAt: new Date().toISOString() } },
                    },
                  ],
                },
              };
              pods.splice(0, pods.length, launcherPod);
            }
            if (
              created.kind === "ConfigMap" &&
              created.metadata.name === `${harnessName}-release`
            ) {
              nodeState.connected = true;
            }
            const copy = structuredClone(created);
            if (created.kind === "NetworkPolicy" || created.kind === "ConfigMap") {
              return ObjectSerializer.deserialize(copy, `V1${created.kind}`);
            }
            return copy;
          },
          async patch(ref: KubernetesObject) {
            const key = objectKey(ref);
            const current = amd64Transport.objects.get(key);
            const updated = {
              ...current,
              ...structuredClone(ref),
              apiVersion: ref.apiVersion ?? current?.apiVersion ?? "v1",
              kind: ref.kind ?? current?.kind ?? "",
              metadata: {
                ...current?.metadata,
                ...ref.metadata,
                name: ref.metadata?.name ?? current?.metadata.name ?? "",
                namespace: ref.metadata?.namespace ?? kubernetesNamespace,
                uid: current?.metadata?.uid ?? randomUUID(),
                resourceVersion: String(Number(current?.metadata?.resourceVersion ?? "0") + 1),
              },
            };
            amd64Transport.objects.set(key, updated);
            return structuredClone(updated);
          },
          async list(_apiVersion: string, kind: string) {
            if (kind === "Pod") {
              return { items: structuredClone(pods) };
            }
            return {
              items: [...amd64Transport.objects.values()]
                .filter((item) => item.kind === kind)
                .map((item) => structuredClone(item)),
            };
          },
          async delete(ref: KubernetesObject) {
            amd64Transport.objects.delete(objectKey(ref));
            if (ref.kind === "Deployment" && ref.metadata?.name === harnessName) {
              pods.length = 0;
            }
          },
        });

        const readinessPort = await listen(
          subtest,
          createServer(tls, async (req, res) => {
            assert.equal(req.method, "GET");
            assert.equal(req.url, `/revisions/${revision.id}/readiness`);
            const config = amd64Transport.objects.get(
              amd64Transport.key("ConfigMap", harnessName),
            ) as V1ConfigMap | undefined;
            assert.ok(config?.data?.transportRef);
            const tokenRef = JSON.parse(config.data.transportRef) as { name: string; key: string };
            const transportSecret =
              (amd64Transport.objects.get(amd64Transport.key("Secret", tokenRef.name)) as
                V1Secret | undefined) ??
              (await core
                .readNamespacedSecret({ name: tokenRef.name, namespace: kubernetesNamespace })
                .catch(() => undefined));
            const transportToken = Buffer.from(
              transportSecret?.data?.[tokenRef.key] ?? "",
              "base64",
            ).toString("utf8");
            assert.equal(req.headers.authorization, `Bearer ${transportToken}`);

            const materialSecret = amd64Transport.objects.get(
              amd64Transport.key("Secret", `${harnessName}-material`),
            ) as V1Secret | undefined;
            if (!materialSecret?.data?.["material.json"]) {
              res.end(JSON.stringify({ state: "starting" }));
              return;
            }
            const parsed = JSON.parse(
              Buffer.from(materialSecret.data["material.json"], "base64").toString("utf8"),
            ) as {
              proofKey: string;
              deliveries: Array<{ sourceId: string; version: string; value: string }>;
            };
            const delivery = parsed.deliveries[0]!;
            const materialProof = createHmac("sha256", Buffer.from(parsed.proofKey, "hex"))
              .update(challenge)
              .update(delivery.value)
              .digest("hex");
            const released = amd64Transport.objects.has(
              amd64Transport.key("ConfigMap", `${harnessName}-release`),
            );
            res.end(
              JSON.stringify({
                state: released ? "serving" : "starting",
                staged: {
                  challenge,
                  materialProof,
                  released,
                  versions: { [delivery.sourceId]: delivery.version },
                  policyHash: sha256Hex(config.data["policy.dw"]!),
                  configHash: sha256Hex(config.data["box.toml"]!),
                },
              }),
            );
          }),
        );

        type DeploymentWrite = NonNullable<
          typeof amd64Transport.clients.apps.createNamespacedDeployment
        >;
        const wrapGatewayWrite =
          (fn: DeploymentWrite): DeploymentWrite =>
          async (request, options) => {
            const written = await fn(request, options);
            if (request.body.metadata.name === gatewayName) {
              amd64Transport.markReady(gatewayName);
            }
            return written;
          };

        assert.ok(
          Reflect.set(
            box.computeDriver,
            "apiClients",
            Promise.resolve({
              ...amd64Transport.clients,
              core: {
                ...amd64Transport.clients.core,
                listNamespace: core.listNamespace.bind(core),
                async readNamespacedSecret(request: { name: string; namespace: string }) {
                  try {
                    return await amd64Transport.clients.core.readNamespacedSecret!(request);
                  } catch {
                    return await core.readNamespacedSecret(request);
                  }
                },
                async listNamespacedPod(request: { labelSelector?: string; namespace: string }) {
                  const labelSelector = request.labelSelector;
                  if (labelSelector?.includes("openclaw.dev/workload-role=gateway")) {
                    return amd64Transport.clients.core.listNamespacedPod!({
                      ...request,
                      labelSelector,
                    });
                  }
                  return { items: structuredClone(pods) };
                },
              },
              apps: {
                ...amd64Transport.clients.apps,
                createNamespacedDeployment: wrapGatewayWrite(
                  amd64Transport.clients.apps.createNamespacedDeployment!,
                ),
                patchNamespacedDeployment: wrapGatewayWrite(
                  amd64Transport.clients.apps.patchNamespacedDeployment!,
                ),
                replaceNamespacedDeployment: wrapGatewayWrite(
                  amd64Transport.clients.apps.replaceNamespacedDeployment!,
                ),
                async listNamespacedDeployment() {
                  return {
                    items: [...amd64Transport.objects.values()].filter(
                      (item) => item.kind === "Deployment",
                    ),
                  };
                },
              },
              objects,
              version: {
                async getCode() {
                  return { gitVersion: "v1.35.9+k3s1" };
                },
              },
            }),
          ),
        );
        assert.ok(Reflect.set(box.computeDriver, "nodeEnrollment", nodeEnrollment));
        const serviceAddress = Reflect.get(box.sandboxDriver, "harnessServiceAddress").bind(
          box.sandboxDriver,
        );
        Object.assign(box.sandboxDriver, {
          observer: Promise.resolve(objects),
          endpointAddresses: async () => [{ cidr: "192.0.2.1/32", port: 443 }],
          harnessServiceAddress: async (
            context: unknown,
            diagnostic: boolean,
            retainedPort?: number,
          ) => {
            const address: string = await serviceAddress(context, diagnostic, retainedPort);
            return diagnostic ? `localhost:${readinessPort}` : address;
          },
        });

        const worker = createControllerWorker({
          pool: new pg.Pool({ connectionString: databaseUrl }),
          drivers: withCustody(box),
          pollIntervalMs: 15,
          maxAttempts: 5,
          emit() {},
        });
        try {
          await worker.start();
          await waitFor("AMD64 Strands Box Agent to activate", async () => {
            const { rows } = await pool.query(
              "SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND idempotency_key=$3",
              [namespaceId, approved.id, `agent_revision:${revision.id}:reconcile`],
            );
            return rows[0]?.state === "succeeded" ? rows[0] : undefined;
          });
          const activeResponse = await inject(
            "GET",
            `${base}/agents/${approved.id}`,
            undefined,
            boxApp,
          );
          assert.equal(activeResponse.statusCode, 200, activeResponse.body);
          assert.equal(activeResponse.json().data.activeRevisionId, revision.id);

          assert.equal(
            (await boxed.resolveAgentChat(principal.id, approved.id, namespaceId)).revision?.id,
            revision.id,
          );

          const deployment = amd64Transport.objects.get(
            amd64Transport.key("Deployment", harnessName),
          ) as V1Deployment | undefined;
          assert.ok(deployment);
          assert.equal(
            deployment.spec?.template?.spec?.nodeSelector?.["kubernetes.io/arch"],
            "amd64",
          );
          const boxContainer = deployment.spec?.template?.spec?.containers?.find(
            ({ name }) => name === "box-workload",
          );
          assert.deepEqual(boxContainer?.securityContext?.seccompProfile, {
            type: "Localhost",
            localhostProfile: "oce-strands-box-v0.3.1.json",
          });

          const config = amd64Transport.objects.get(
            amd64Transport.key("ConfigMap", harnessName),
          ) as V1ConfigMap | undefined;
          assert.equal(config?.immutable, true);
          const boxToml = config?.data?.["box.toml"] ?? "";
          assert.ok(
            boxToml.includes(
              'exec = ["/usr/bin/tini", "/usr/bin/env", "/usr/local/bin/node", "/usr/lib/x86_64-linux-gnu", "/app/node_modules", "/opt/oce/runtime"]\n',
            ),
          );
          assert.doesNotMatch(boxToml, /aarch64|lib64/u);

          const release = amd64Transport.objects.get(
            amd64Transport.key("ConfigMap", `${harnessName}-release`),
          ) as V1ConfigMap | undefined;
          assert.equal(release?.immutable, true);
          const releaseData = JSON.parse(release?.data?.release ?? "{}") as {
            sandboxId: string;
            podUid: string;
            configurationId: string;
            configHash: string;
            policyHash: string;
          };
          assert.equal(releaseData.sandboxId, deployment.metadata?.uid);
          assert.equal(releaseData.podUid, podUid);
          assert.equal(releaseData.configurationId, revision.configurationId);
          assert.equal(releaseData.configHash, sha256Hex(boxToml));
          assert.equal(releaseData.policyHash, sha256Hex(config?.data?.["policy.dw"] ?? ""));

          const stop = await inject(
            "POST",
            `${base}/agents/${approved.id}/stop`,
            undefined,
            boxApp,
          );
          assert.equal(stop.statusCode, 202, stop.body);
          await waitFor("AMD64 Strands Box Agent to stop", async () => {
            const { rows } = await pool.query(
              "SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped' ORDER BY created_at DESC LIMIT 1",
              [namespaceId, approved.id],
            );
            return rows[0]?.state === "succeeded" ? rows[0] : undefined;
          });
          assert.equal(
            amd64Transport.objects.has(amd64Transport.key("Deployment", harnessName)),
            false,
          );
          assert.equal(
            amd64Transport.objects.has(amd64Transport.key("ConfigMap", `${harnessName}-release`)),
            false,
          );
          assert.equal(
            amd64Transport.objects.has(amd64Transport.key("Secret", `${harnessName}-material`)),
            false,
          );
        } finally {
          await worker.stop();
        }
      },
    );

    await t.test(
      "a missing tenant Namespace cannot confirm a mixed Gateway and Proxy withdrawal",
      async () => {
        const retirementClients = Reflect.get(compute, "apiClients");
        assert.ok(Reflect.set(compute, "apiClients", admissionClients));
        const mixedMaterial = randomUUID();
        material.push(mixedMaterial);
        const mixedSource = await request(
          "POST",
          `${base}/credential-sources`,
          {
            name: "Mixed Gateway and Proxy Source",
            type: "static",
            config: { provider_preset: "openai" },
            secret: mixedMaterial,
          },
          201,
        );
        const mixedValues = {
          ...createHarnessConfiguration("openclaw", "gpt-4.1"),
          cron: { webhookToken: "${GW_HOOK_TOKEN}" },
        };
        const mixedConfiguration = await request(
          "POST",
          `${base}/configurations`,
          {
            kind: "agent",
            values: mixedValues,
            secretBindings: { GW_HOOK_TOKEN: { source: mixedSource.ref } },
          },
          201,
        );
        const mixedAgent = await request(
          "POST",
          `${base}/agents`,
          {
            name: "Mixed Gateway and Proxy Agent",
            configurationId: mixedConfiguration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: mixedSource.id },
            credentialSources: [{ sourceId: mixedSource.id }],
          },
          201,
        );
        const mixedAgentPath = `${base}/agents/${mixedAgent.id}`;
        const mixedNetworking = `${mixedAgentPath}/sandbox-policy/networking`;
        await request("PATCH", `${mixedNetworking}/editing`, { enabled: true }, 200);
        await request("PUT", mixedNetworking, { expectedVersion: 1, additions: [grant] }, 200);
        const deployment = await request("POST", `${mixedAgentPath}/deploy`, {}, 202);
        assert.ok(Reflect.set(compute, "apiClients", retirementClients));
        const mixedRevision = await state.read((view) =>
          view.revisions.findRevision(namespaceId, mixedAgent.id, deployment.id),
        );
        assert.ok(mixedRevision?.credentialDeployment);
        assert.equal(mixedRevision.secretBindings?.GW_HOOK_TOKEN?.source.id, mixedSource.id);
        assert.equal(mixedRevision.credentialDeployment.bindings[0]?.sourceRef.id, mixedSource.id);

        // The API admitted the real mixed policy. Control only the external state reached after
        // delivery; the test exercises actual withdrawal, Stop, Compute and Proxy decisions.
        const mixedSandboxId = "controlled-mixed-sandbox";
        const mixedTargetName = `credential-target-${digest(mixedAgent.id)}-rev-${digest(mixedRevision.id)}`;
        const target = compute.manifest(
          "v1",
          "ConfigMap",
          mixedTargetName,
          {
            namespaceId,
            agentId: mixedAgent.id,
            servicePrincipalId: mixedRevision.servicePrincipalId,
            revisionId: mixedRevision.id,
          },
          { name: kubernetesNamespace, plane: "control" },
        );
        stopTransport.objects.set(stopTransport.key("ConfigMap", mixedTargetName), {
          ...target,
          metadata: { ...target.metadata, uid: "controlled-mixed-target", resourceVersion: "1" },
          immutable: true,
          data: { sandboxId: mixedSandboxId },
        });
        const mixedSandboxName = sandbox.harnessResource!({
          namespace: placedNamespace,
          revision: mixedRevision,
        }).resourceName;
        const mixedProvider = openShellCredentialProviderName(
          mixedRevision.credentialDeployment.bindings[0]!,
        );
        nativeTransport.seed(mixedSource.id, mixedProvider);
        nativeTransport.seedSandbox(mixedRevision, mixedSandboxName, mixedSandboxId);
        await pool.query(
          "UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour' WHERE idempotency_key=$1 AND state='queued'",
          [`agent_revision:${mixedRevision.id}:reconcile`],
        );
        const active = await state.transact((unit) =>
          unit.agents.compareAndSetActiveRevision(
            namespaceId,
            mixedAgent.id,
            undefined,
            mixedRevision.id,
          ),
        );
        assert.equal(active?.activeRevisionId, mixedRevision.id);
        const mixedWithdrawal = `${mixedAgentPath}/credential-sources/${mixedSource.id}`;
        await request("POST", `${mixedWithdrawal}/withdraw`, undefined, 202);
        nativeTransport.effectivePolicyPermissive = true;
        const mixedWorker = createWorker();
        try {
          await mixedWorker.start();
          await waitFor("the mixed Proxy withdrawal to remain unconfirmed", async () => {
            const status = await request("GET", `${mixedWithdrawal}/withdrawal`, undefined, 200);
            return status.state === "pending" && status.reason === "DEPENDENCY_UNAVAILABLE"
              ? status
              : undefined;
          });
          assert.deepEqual((nativeTransport.sandbox(mixedSandboxName)!.spec as Wire).providers, [
            mixedProvider,
          ]);

          // A Kubernetes Namespace can disappear while its independently managed Sandbox remains.
          // Refuse external cleanup as well, so Stop must not claim that the shared Source is gone.
          stopTransport.objects.delete(stopTransport.key("Namespace", kubernetesNamespace));
          for (const key of stopTransport.objects.keys()) {
            if (key.includes(`:${kubernetesNamespace}:`)) {
              stopTransport.objects.delete(key);
            }
          }
          nativeTransport.sandboxCleanupRefused = true;
          const waitForStop = () =>
            waitFor("the mixed Agent Stop work to settle", async () => {
              const { rows } = await pool.query(
                "SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped' ORDER BY created_at DESC LIMIT 1",
                [namespaceId, mixedAgent.id],
              );
              return ["succeeded", "failed_permanent"].includes(rows[0]?.state)
                ? rows[0]
                : undefined;
            });
          await request("POST", `${mixedAgentPath}/stop`, undefined, 202);
          const stopped = await waitForStop();
          assert.equal(stopped.state, "failed_permanent", stopped.reason_code);
          const status = await request("GET", `${mixedWithdrawal}/withdrawal`, undefined, 200);
          assert.equal(status.state, "pending");
          assert.deepEqual((nativeTransport.sandbox(mixedSandboxName)!.spec as Wire).providers, [
            mixedProvider,
          ]);
          const { rows: audit } = await pool.query(
            "SELECT count(*)::int AS count FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw' AND outcome='success'",
            [namespaceId, mixedAgent.id],
          );
          assert.equal(audit[0].count, 0);

          // On replay, confirmed removal of the exact Sandbox revokes this Agent's access even
          // when the target ConfigMap vanished with the Namespace. The Source owner retires any
          // remaining workspace Provider copy separately when the Source itself is retired.
          nativeTransport.sandboxCleanupRefused = false;
          await request("POST", `${mixedAgentPath}/stop`, undefined, 202);
          const retried = await waitForStop();
          assert.equal(retried.state, "succeeded", retried.reason_code);
          assert.equal(nativeTransport.sandbox(mixedSandboxName), undefined);
          const revoked = await state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(
              namespaceId,
              mixedRevision.id,
              mixedSource.id,
            ),
          );
          assert.equal(revoked?.state, "revoked");
          assert.ok(
            await nativeTransport.client.getProvider(kubernetesNamespace, mixedProvider, t.signal),
            "per-Agent revocation does not claim Source-owned Provider custody was erased",
          );
          const { rows: confirmation } = await pool.query(
            "SELECT actor_id, details->>'revisionId' AS revision_id FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw' AND outcome='success'",
            [namespaceId, mixedAgent.id],
          );
          assert.deepEqual(confirmation, [
            { actor_id: principal.id, revision_id: mixedRevision.id },
          ]);
        } finally {
          await mixedWorker.stop();
          nativeTransport.effectivePolicyPermissive = false;
          nativeTransport.sandboxCleanupRefused = false;
        }
      },
    );

    await t.test(
      "successor admission preserves a Source's Proxy policy after removing its Gateway binding",
      async () => {
        const retirementClients = Reflect.get(compute, "apiClients");
        const values = createHarnessConfiguration("openclaw", "gpt-4.1");
        const configuration = await request(
          "POST",
          `${base}/configurations`,
          {
            kind: "agent",
            values: { ...values, cron: { webhookToken: "${GW_HOOK_TOKEN}" } },
            secretBindings: { GW_HOOK_TOKEN: { source: nativeSource.ref } },
          },
          201,
        );
        const agent = await request(
          "POST",
          `${base}/agents`,
          {
            name: "Gateway binding removed, Proxy retained",
            configurationId: configuration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
            credentialSources: [{ sourceId: nativeSource.id }],
          },
          201,
        );
        const agentPath = `${base}/agents/${agent.id}`;
        const networking = `${agentPath}/sandbox-policy/networking`;
        await request("PATCH", `${networking}/editing`, { enabled: true }, 200);
        await request("PUT", networking, { expectedVersion: 1, additions: [grant] }, 200);
        try {
          assert.ok(Reflect.set(compute, "apiClients", admissionClients));
          const first = await request("POST", `${agentPath}/deploy`, {}, 202);
          const revision = await state.read((view) =>
            view.revisions.findRevision(namespaceId, agent.id, first.id),
          );
          assert.ok(revision?.credentialDeployment);
          assert.equal(revision.secretBindings?.GW_HOOK_TOKEN?.source.id, nativeSource.id);
          assert.equal(revision.credentialDeployment.bindings[0]?.sourceRef.id, nativeSource.id);

          await request(
            "PATCH",
            `${base}/configurations/${configuration.id}`,
            { expectedGeneration: configuration.generation, values, secretBindings: {} },
            200,
          );
          const redeployed = await request("POST", `${agentPath}/deploy`, {}, 202);
          const next = await state.read((view) =>
            view.revisions.findRevision(namespaceId, agent.id, redeployed.id),
          );
          assert.ok(next?.credentialDeployment);
          // Both candidates are admitted through the API; neither is activated or run here.
          assert.equal(next.gatewayTokenServiceInstanceId, undefined);
          assert.deepEqual(next.secretBindings ?? {}, {});
          assert.deepEqual(
            next.credentialDeployment.bindings,
            revision.credentialDeployment.bindings,
          );
          const requests = [
            {
              binary: grant.binary,
              host: grant.host,
              ports: grant.ports,
              requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
            },
          ];
          assert.deepEqual(next.credentialDeployment.injectionPolicies, [
            { bindingRef: "model", allowedRequests: requests },
          ]);
          assert.deepEqual(
            next.credentialDeployment.injectionPolicies,
            revision.credentialDeployment.injectionPolicies,
          );
          assert.deepEqual(next.credentialDeployment.networkAccessPolicy.allowed, [
            { binary: grant.binary, host: grant.host, ports: grant.ports },
          ]);
        } finally {
          assert.ok(Reflect.set(compute, "apiClients", retirementClients));
        }
      },
    );

    for (const value of material) {
      assert.equal(
        publicResponses.some((body) => body.includes(value)),
        false,
      );
      assert.equal(metadata.rows[0].metadata.includes(value), false);
      assert.equal(JSON.stringify(logs).includes(value), false);
      const leaked = await pool.query(
        "SELECT count(*)::int AS count FROM occ.audit_events AS a WHERE namespace_id=$1 AND to_jsonb(a)::text LIKE $2",
        [namespaceId, `%${value}%`],
      );
      assert.equal(leaked.rows[0].count, 0);
    }
  },
);
