import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";

import {
  KubernetesObjectApi,
  type V1ConfigMap,
  type V1Deployment,
  type V1Secret,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import { OAuthAccountTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { openShellProviderName } from "../../apps/controller/src/backends/openshell/backend.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { gatewayStartupSourceDelivery } from "../../apps/controller/src/composition/token-service.ts";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import { openShellCredentialProviderName } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import { stagedCredentialPolicies } from "../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import {
  managedCliInstalls,
  managedMcpInstalls,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { refreshCodexOAuthGrant } from "../../apps/controller/src/drivers/token-service/codex-device-authorization.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import {
  ANY_EXECUTABLE,
  ConfigurationValidationError,
  injectionRequestMatch,
  type AgentRevision,
  type ComputeRevisionContext,
  type CredentialProxyDriver,
  type CredentialSourceReference,
  type CredentialUpdateNotification,
  type IAMDriver,
  type PrivateSecretStore,
  type ResolvedCredential,
} from "../../packages/contracts/src/index.ts";
import { sha256Hex } from "../../packages/utils/src/index.ts";
import {
  ActivationPendingError,
  CredentialDeploymentFailedError,
  DependencyUnavailableError,
  OpenClawController,
  PostgresWorkQueue,
  ResourceStateConflictError,
  ScopeViolationError,
  repositoryRetirementWorkKey,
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
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { databaseUrl } from "../helpers/postgres-database.mjs";
import { assertSameAnswer } from "../helpers/refusal-answers.ts";
import { listen } from "../helpers/listen.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor, waitUntil, within } from "../helpers/wait-for.ts";
import { digest } from "../helpers/kubernetes-routed-scenarios.mjs";
import type { FixtureDriver } from "../helpers/kubernetes-workspace-setup.ts";
import { createDedicatedDeployKubernetesFixture } from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import { bindWireServer } from "../conformance/openshell-gateway-wire-fixture.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "./sandbox-driver-installation-fixture.ts";
import { attachStagedBoxKubernetesHarness } from "./strands-box-staged-fixture.ts";
import { STOCK_RESPONSES_MATCH } from "../../apps/controller/src/drivers/sandbox/strands-box/model.ts";
import { fixtureOAuthIssuer, oauthIssuerWithTransport } from "../helpers/oauth-issuer.ts";

type Wire = Record<string, unknown>;

async function withRevokedSourceAccess(
  iam: IAMDriver,
  principalId: string,
  source: CredentialSourceReference,
  run: () => Promise<void>,
) {
  const descriptor = Object.getOwnPropertyDescriptor(iam, "authorize");
  const authorize = iam.authorize;
  iam.authorize = async function (this: IAMDriver, input) {
    if (
      input.principalId === principalId &&
      input.resource.kind === source.kind &&
      input.resource.namespaceId === source.namespaceId &&
      input.resource.id === source.id
    ) {
      return {
        driverId: iam.id,
        allowed: false,
        reason: "revoked",
        evidence: { groupIds: [], bindingIds: [], roleIds: [], restrictionIds: [] },
      };
    }
    return authorize.call(this, input);
  };
  try {
    await run();
  } finally {
    if (descriptor) {
      Object.defineProperty(iam, "authorize", descriptor);
    } else {
      assert.ok(Reflect.deleteProperty(iam, "authorize"));
    }
  }
}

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
    ImportProviderProfiles: (request) => {
      const profiles = request.profiles as Wire[];
      const supplied = profiles[0]?.profile as Wire;
      const id = String(supplied.id);
      const profile: Wire = { ...supplied, resource_version: "1", scope: "workspace" };
      const existing = copies.get(id) ?? {};
      copies.set(id, { ...existing, profile });
      return { imported: true };
    },
    CreateProvider: (request) => {
      const supplied = request.provider as Wire;
      const metadata = supplied.metadata as Wire;
      const name = String(metadata.name);
      const provider: Wire = {
        metadata: {
          ...metadata,
          id: randomUUID(),
          name,
          workspace,
          resource_version: "1",
          labels: metadata.labels as Record<string, string>,
        },
        type: String(supplied.type),
        profile_workspace: String(supplied.profile_workspace),
        config: supplied.config as Record<string, string>,
      };
      const existing = copies.get(name) ?? {};
      copies.set(name, { ...existing, provider });
      return { provider };
    },
    AttachSandboxProvider: (request) => {
      const entry = sandboxes.get(String(request.sandbox));
      assert.ok(entry);
      const sandbox = entry.sandbox;
      const metadata = sandbox.metadata as Wire;
      assert.equal(String(request.expected_resource_version), metadata.resource_version);
      const providerName = String(request.provider);
      const copy = copies.get(providerName);
      assert.ok(copy?.provider);
      const providerMeta = copy.provider.metadata as Wire;
      const spec = sandbox.spec as Wire;
      const mutationId = randomUUID();
      (spec.providers as string[]).push(providerName);
      spec.provider_attachment_epoch = mutationId;
      metadata.resource_version = String(BigInt(String(metadata.resource_version)) + 1n);
      const receipt = {
        receipt_id: randomUUID(),
        mutation_id: mutationId,
        provider: providerName,
        workspace,
        kind: "PROVIDER_MUTATION_KIND_ATTACH",
        desired: {
          sandbox_id: metadata.id,
          sandbox: metadata.name,
          attachment_epoch: mutationId,
          provider_id: providerMeta.id,
          provider_resource_version: providerMeta.resource_version,
        },
        persisted_time: { seconds: String(Math.floor(Date.now() / 1000)), nanos: 0 },
      };
      receipts.set(receipt.receipt_id, receipt);
      actions.push("provider-attached");
      return { sandbox, attached: true, receipt };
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
          "../../apps/controller/src/backends/openshell/proto/gateway.proto",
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
  const endpoint = `127.0.0.1:${port}`;
  const client = new GrpcOpenShellGatewayClient({ endpoint });
  t.after(() => {
    client.close();
    server.forceShutdown();
  });
  return {
    client,
    endpoint,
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
    seedSandbox(
      revision: Readonly<AgentRevision>,
      name: string,
      id: string,
      initialProviders?: string[],
    ) {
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
          providers: initialProviders ?? bindings.map(openShellCredentialProviderName),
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
    const scannedNamespaces = [namespaceId];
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
      mode: "static",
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
      mode: "static",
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
    const installationOAuthTemplate = catalog
      .json()
      .data.find(
        (entry: { namespaceId?: string; current: { mode: string } }) =>
          entry.namespaceId === undefined && entry.current.mode !== "static",
      );
    assert.ok(installationOAuthTemplate);
    const wrongMode = remember(
      await inject("POST", `${base}/credential-sources`, {
        ...selectedBody,
        connectionTemplateId: installationOAuthTemplate.id,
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
      mode: "static",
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

    const deploymentEffects = async (
      selectedSourceId = sourceId,
      selectedAgent = agent,
      selectedNamespaceId = namespaceId,
    ) =>
      (
        await pool.query(
          `SELECT
          (SELECT count(*)::int FROM occ.iam_roles WHERE namespace_id=$1 AND id=$5) AS roles,
          (SELECT count(*)::int FROM occ.iam_access_bindings WHERE namespace_id=$1 AND identity_subject_id=$4 AND resource_kind='credential_source' AND resource_id=$3) AS bindings,
          (SELECT count(*)::int FROM occ.audit_events WHERE namespace_id=$1 AND resource_kind='credential_source' AND resource_id=$3 AND action='openclaw.iam.access_bindings.create' AND details->>'reason'='agent_deploy' AND details->>'agentId'=$2) AS grant_audits,
          (SELECT count(*)::int FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2) AS revisions,
          (SELECT count(*)::int FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND revision_id IS NOT NULL) AS work`,
          [
            selectedNamespaceId,
            selectedAgent.id,
            selectedSourceId,
            selectedAgent.servicePrincipalId,
            `role_${selectedNamespaceId}_agent_credential_source_operate`,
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
    // A saved rule at the port range limit, with the model port inside its first range.
    const rangedGrant = {
      ...grant,
      id: "ranged-model-egress",
      binary: "/usr/bin/ranged",
      ports: [
        { from: 400, to: 500 },
        ...Array.from({ length: 15 }, (_, index) => ({
          from: 1001 + 2 * index,
          to: 1001 + 2 * index,
        })),
      ],
    };
    const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.0");
    assert.ok(slack);
    const slackGrant = {
      id: "slack",
      binary: slack.binaryPath,
      host: slack.endpoint.host,
      ports: grant.ports,
    };
    const customCodexGrant = {
      id: "codex-custom-model-egress",
      binary: OPEN_SHELL_CODEX_BINARIES[0],
      host: "llm.example.test",
      ports: [{ from: 8443, to: 8443 }],
    };
    const customCodexV2Grant = {
      id: "codex-custom-v2-model-egress",
      binary: OPEN_SHELL_CODEX_BINARIES[0],
      host: "llm-v2.example.test",
      ports: [{ from: 8443, to: 8443 }],
    };
    const customOpenClawGrant = {
      id: "openclaw-custom-model-egress",
      binary: "/usr/local/bin/node",
      host: "llm.example.test",
      ports: [{ from: 443, to: 443 }],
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
        customCodexGrant,
        customCodexV2Grant,
        customOpenClawGrant,
        { ...rangedGrant, ports: [{ from: 1, to: 65535 }] },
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
    const proxy = credentialDeliveryRegistration.require("credential_proxy");
    assert.ok(proxy instanceof OpenShellCredentialProxyDriver);
    assert.equal(sandbox, runtime.sandboxDriver);
    const credentialSourceDelivery = credentialSourceDeliveryBinding(runtime);
    assert.ok(credentialSourceDelivery);
    function selectedController(
      drivers: typeof runtime,
      tokenServiceId?: string,
      oauthIssuer?: ReturnType<typeof fixtureOAuthIssuer>,
    ) {
      const selected = new OpenClawController(controller.installation, {
        state,
        ...installationControllerOptions(drivers.installation),
        ...(oauthIssuer && { oauthIssuer }),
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
    assert.equal(nativeController.selectedDriver("credential_proxy"), proxy);
    const pluginDriver = new OCCPluginDriver();
    nativeController.installPluginDrivers([pluginDriver]);
    const nativeApp = createApp(nativeController);

    const request = async (
      method: string,
      path: string,
      body: object | undefined,
      status: number,
      selectedApp = nativeApp,
    ) => {
      const response = remember(await inject(method, path, body, selectedApp));
      assert.equal(response.statusCode, status, response.body);
      return status === 204 ? undefined : response.json().data;
    };
    const observeGateway = async (context: TestContext, driver: typeof runtime.computeDriver) => {
      const arrivals: string[] = [];
      const port = await listen(
        context,
        createServer((incoming, reply) => {
          arrivals.push(`${incoming.method} ${incoming.url}`);
          incoming.resume();
          reply.writeHead(200, { "content-type": "application/json" });
          reply.end(
            JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }),
          );
        }),
      );
      // Keep the real Compute admission, model, and revision route. Only a
      // genuinely available endpoint can reach the loopback Gateway fixture.
      assert.ok(driver instanceof KubernetesComputeDriver);
      const resolve = driver.getChatCompletionsEndpoint.bind(driver);
      const endpoint = context.mock.method(
        driver,
        "getChatCompletionsEndpoint",
        (active: AgentRevision) => {
          const selected = resolve(active);
          if (selected.status !== "available") {
            return selected;
          }
          const url = new URL(selected.url);
          url.protocol = "http:";
          url.host = `127.0.0.1:${port}`;
          return { ...selected, url: url.href };
        },
      );
      return { arrivals, restore: () => endpoint.mock.restore() };
    };
    const expectChat = async (app: typeof nativeApp, active: AgentRevision, arrivals: string[]) => {
      const response = await inject(
        "POST",
        `/agents/${active.agentId}/chat`,
        { messages: [{ role: "user", content: "Hello" }] },
        app,
      );
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().choices[0].message.content, "ok");
      assert.deepEqual(arrivals, [
        `POST /http-chat/namespaces/${namespaceId}/agents/${active.agentId}/revisions/${active.id}/v1/chat/completions`,
      ]);
    };
    const createStaticSource = async (
      name: string,
      options: { config?: object; connectionTemplateId?: string } = {},
      selectedApp = nativeApp,
    ) => {
      const secret = randomUUID();
      material.push(secret);
      return request(
        "POST",
        `${base}/credential-sources`,
        { name, type: "static", ...options, secret },
        201,
        selectedApp,
      );
    };
    const createDedicatedAgent = (
      name: string,
      options: {
        configurationId?: string;
        sourceId?: string;
        plugins?: object;
      } = {},
      selectedApp = nativeApp,
    ) => {
      const selectedSourceId = options.sourceId ?? nativeSource.id;
      return request(
        "POST",
        `${base}/agents`,
        {
          name,
          configurationId: options.configurationId ?? configurationId,
          executionMode: "dedicated",
          harnessAuth: { method: "credential_source", sourceId: selectedSourceId },
          credentialSources: [{ sourceId: selectedSourceId }],
          ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
        },
        201,
        selectedApp,
      );
    };
    const setNetworkingAdditions = async (
      agentId: string,
      additions: object[],
      expectedVersion: number,
      enableEditing = false,
    ) => {
      const networkingPath = `${base}/agents/${agentId}/sandbox-policy/networking`;
      if (enableEditing) {
        await request("PATCH", `${networkingPath}/editing`, { enabled: true }, 200);
      }
      return request("PUT", networkingPath, { expectedVersion, additions }, 200);
    };
    const deferReconcileWork = async (candidate: { agentId: string; id: string }) => {
      const deferred = await pool.query(
        "UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour' WHERE namespace_id=$1 AND agent_id=$2 AND revision_id=$3 AND idempotency_key=$4 AND state='queued'",
        [namespaceId, candidate.agentId, candidate.id, `agent_revision:${candidate.id}:reconcile`],
      );
      assert.equal(deferred.rowCount, 1);
    };
    const activateRevisionDirectly = async (candidate: { agentId: string; id: string }) => {
      const active = await state.transact((unit) =>
        unit.agents.compareAndSetActiveRevision(
          namespaceId,
          candidate.agentId,
          undefined,
          candidate.id,
        ),
      );
      assert.equal(active?.activeRevisionId, candidate.id);
    };
    const withCustody = (drivers: typeof runtime) => ({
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
    });
    const withWorker = async <T>(
      drivers: typeof runtime,
      run: () => Promise<T>,
      maxAttempts = 1,
      workerPool = new pg.Pool({ connectionString: databaseUrl }),
      convergenceTimeoutMs?: number,
      emit: (event: Readonly<Record<string, unknown>>) => void = () => {},
    ): Promise<T> => {
      const worker = createControllerWorker({
        pool: workerPool,
        drivers: withCustody(drivers),
        pollIntervalMs: 15,
        maxAttempts,
        ...(convergenceTimeoutMs !== undefined && { convergenceTimeoutMs }),
        emit,
      });
      try {
        await worker.start();
        return await run();
      } finally {
        await worker.stop();
      }
    };
    type StopWork = { id: string; state: string; reason_code: string | null };
    const waitForStopWork = (agentId: string, label = "the Agent Stop work to complete") =>
      waitFor(label, async () => {
        const { rows } = await pool.query<StopWork>(
          "SELECT idempotency_key AS id, state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped' ORDER BY created_at DESC LIMIT 1",
          [namespaceId, agentId],
        );
        return ["succeeded", "failed_permanent"].includes(rows[0]?.state ?? "")
          ? rows[0]
          : undefined;
      });
    const waitForReconcileWork = (agentId: string, revisionId: string, label: string) =>
      waitFor(label, async () => {
        const { rows } = await pool.query<{ state: string; reason_code: string | null }>(
          "SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND idempotency_key=$3",
          [namespaceId, agentId, `agent_revision:${revisionId}:reconcile`],
        );
        return rows[0]?.state === "succeeded" ? rows[0] : undefined;
      });

    const nativeSource = await createStaticSource("Production admission source", {
      config: { provider_preset: "openai" },
    });

    // An otherwise authorized guided provisioning caller cannot use this Source
    // without its exact operate grant. The denial must leave no work or resources.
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
      assert.deepEqual(await guidedEffects(), effectsBeforeGuided);
    } finally {
      nativeController.selectDriver("configuration", originalConfigurationDriver.id);
      await pool.query("DELETE FROM occ.iam_access_bindings WHERE id=$1", [guidedBindingId]);
      await pool.query("DELETE FROM occ.iam_roles WHERE id=$1", [guidedRoleId]);
    }
    const providerless = await createStaticSource("Source without a provider preset");
    const providerlessId: string = providerless.id;
    const dedicatedAgent = await createDedicatedAgent(`Native saved grant ${randomUUID()}`, {
      sourceId: providerlessId,
    });
    const dedicatedId: string = dedicatedAgent.id;
    // Exact source permission cannot supply a missing provider association.
    const noPreset = await inject("POST", `${base}/agents/${dedicatedId}/deploy`, {}, nativeApp);
    assert.equal(noPreset.statusCode, 409, noPreset.body);
    assert.equal(
      noPreset.json().error.message,
      "The Harness credential source has no permitted model provider preset.",
    );
    assert.deepEqual(await deploymentEffects(providerlessId, dedicatedAgent), noDeploymentEffects);
    await request(
      "PATCH",
      `${base}/agents/${dedicatedId}`,
      {
        configurationId,
        harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
        credentialSources: [{ sourceId: nativeSource.id }],
      },
      200,
    );

    // Exercise model and destination refusals through the qualified Compute/Sandbox path.
    // The same transaction must roll back temporary IAM grants, revision, and queued work.
    for (const configuration of [unknown, hostileEndpoint]) {
      assert.equal(configuration.statusCode, 201, configuration.body);
      await request(
        "PATCH",
        `${base}/agents/${dedicatedId}`,
        { configurationId: configuration.json().data.id },
        200,
      );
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
    await request("PATCH", `${base}/agents/${dedicatedId}`, { configurationId }, 200);

    // The Google release declares its account in Agent.plugins. Submit only that selection.
    const google = managedCliInstalls.find(
      ({ packageName }) => packageName === "oce-google-workspace",
    );
    assert.ok(google);
    const googleTemplate = await request(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Gmail Plugin access",
        mode: "static",
        destinations: [
          { method: "GET", host: "gmail.googleapis.com", port: 443, path: "/gmail/v1/users/**" },
        ],
      },
      201,
    );
    const googleTemplateId: string = googleTemplate.id;
    const googleSource = await createStaticSource("Gmail Source", {
      connectionTemplateId: googleTemplateId,
    });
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
    await request(
      "POST",
      `${base}/iam/access-bindings`,
      {
        subjectKind: "identity",
        subjectId: authorId,
        roleId: sourceRole.json().data.id,
        resourceKind: "credential_source",
        resourceId: nativeSource.id,
      },
      201,
    );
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

    await request("DELETE", `${base}/credential-sources/${providerlessId}`, undefined, 204);

    const retirementSource = await createStaticSource("Native retirement source", {
      config: { provider_preset: "openai" },
    });
    const retirementId: string = retirementSource.id;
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

    await setNetworkingAdditions(dedicatedId, [grant, wildcardGrant], 1, true);
    const persistedPolicy = await pool.query(
      "SELECT document->'additions' AS additions FROM occ.sandbox_policies WHERE namespace_id=$1 AND agent_id=$2",
      [namespaceId, dedicatedId],
    );
    assert.deepEqual(persistedPolicy.rows[0]?.additions, [grant, wildcardGrant]);
    const refusedGrant = await inject(
      "POST",
      `${base}/agents/${dedicatedId}/deploy`,
      {},
      nativeApp,
    );
    assert.equal(refusedGrant.statusCode, 409, refusedGrant.body);
    assert.equal(
      refusedGrant.json().error.message,
      "A saved wildcard network rule covers the model credential host. Make the rule exact or remove it.",
      refusedGrant.body,
    );
    assert.deepEqual(await deploymentEffects(nativeSource.id, dedicatedAgent), noDeploymentEffects);
    // Saved exact rules for other executables on the model host lose port 443 to the model route.
    await setNetworkingAdditions(dedicatedId, [grant, ambiguousGrant], 2);
    const admittedRevision = await request("POST", `${base}/agents/${dedicatedId}/deploy`, {}, 202);
    const expectedSources = [{ sourceId: nativeSource.id }];
    assert.deepEqual(admittedRevision.credentialSources, expectedSources);
    const publicRevision = await request(
      "GET",
      `${base}/agents/${dedicatedId}/revisions/${admittedRevision.id}`,
      undefined,
      200,
    );
    assert.deepEqual(publicRevision.credentialSources, expectedSources);
    const revision = await nativeController.transact((unit) =>
      unit.revisions.findRevision(namespaceId, dedicatedId, admittedRevision.id),
    );
    assert.equal(revision?.executionAdmission.version, 8);
    assert.deepEqual(revision?.credentialDeployment?.injectionPolicies, [
      {
        bindingRef: "model",
        allowedRequests: [
          {
            presentation: { header: "authorization" },
            binary: ANY_EXECUTABLE,
            host: grant.host,
            ports: grant.ports,
            requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
          },
        ],
      },
    ]);

    assert.deepEqual(
      revision?.credentialDeployment?.networkAccessPolicy.allowed,
      revision?.credentialDeployment?.injectionPolicies[0]?.allowedRequests.map(
        ({ presentation: _presentation, ...match }) => match,
      ),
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
      allowedRequests: [{ ...pluginRequest, presentation: { header: "authorization" } }],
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
      "SELECT occ.deployment_request_matches_have_valid_shape($1::jsonb) AS network, occ.credential_injection_rules_are_valid($2::jsonb) AS injection",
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
      projection: { environment: "OTHER_TOKEN" },
    });
    duplicatePluginConsumer.credential_deployment.injectionPolicies.push({
      bindingRef: "duplicate",
      allowedRequests: [{ ...pluginRequest, presentation: { header: "authorization" } }],
    });
    assert.equal(
      await structurallyValid(duplicatePluginConsumer),
      false,
      "Plugin consumer keys must be unique",
    );

    // Console's standard Codex Configuration deliberately keeps its Gateway provider on
    // loopback. Admission must approve the Compute-owned upstream without widening the Source.
    const codexValues = createHarnessConfiguration("codex", "gpt-4.1");
    const codexConfiguration = await request(
      "POST",
      `${base}/configurations`,
      { kind: "agent", values: codexValues },
      201,
    );
    const codexAgent = await createDedicatedAgent(`Native Codex ${randomUUID()}`, {
      configurationId: codexConfiguration.id,
    });
    // A saved wildcard covering the model host is refused by name.
    await setNetworkingAdditions(codexAgent.id, [wildcardGrant], 1, true);
    const codexDeploymentBeforeRefusal = await deploymentEffects(nativeSource.id, codexAgent);
    const wildcardDeployment = await inject(
      "POST",
      `${base}/agents/${codexAgent.id}/deploy`,
      {},
      nativeApp,
    );
    assert.equal(wildcardDeployment.statusCode, 409, wildcardDeployment.body);
    assert.equal(
      wildcardDeployment.json().error.message,
      "A saved wildcard network rule covers the model credential host. Make the rule exact or remove it.",
    );
    assert.deepEqual(
      await deploymentEffects(nativeSource.id, codexAgent),
      codexDeploymentBeforeRefusal,
    );
    // An exact rule for any executable on the model host loses port 443 to the model route.
    await setNetworkingAdditions(codexAgent.id, [grant], 2);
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
    const codexAdmitted = await request("POST", `${base}/agents/${codexAgent.id}/deploy`, {}, 202);
    const codexRevision = await nativeController.transact((unit) =>
      unit.revisions.findRevision(namespaceId, codexAgent.id, codexAdmitted.id),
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
            presentation: { header: "authorization" },
            binary: ANY_EXECUTABLE,
            host: codexGrant.host,
            ports: codexGrant.ports,
            requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
          },
        ],
      },
    ]);

    assert.deepEqual(
      codexRevision?.credentialDeployment?.networkAccessPolicy.allowed,
      codexRevision?.credentialDeployment?.injectionPolicies[0]?.allowedRequests.map(
        ({ presentation: _presentation, ...match }) => match,
      ),
    );

    // Taking the model port out of a saved rule at the range limit splits one range in two.
    // The other ports stay reachable in a second request instead of failing admission.
    const rangedAgent = await createDedicatedAgent(`Native Codex ranged ${randomUUID()}`, {
      configurationId: codexConfiguration.id,
    });
    await setNetworkingAdditions(rangedAgent.id, [rangedGrant], 1, true);
    const rangedAdmitted = await request(
      "POST",
      `${base}/agents/${rangedAgent.id}/deploy`,
      {},
      202,
    );
    const rangedRevision = await nativeController.transact((unit) =>
      unit.revisions.findRevision(namespaceId, rangedAgent.id, rangedAdmitted.id),
    );
    const residualPorts = [
      { from: 400, to: 442 },
      { from: 444, to: 500 },
      ...rangedGrant.ports.slice(1),
    ];
    assert.deepEqual(
      rangedRevision?.credentialDeployment?.networkAccessPolicy.allowed.filter(
        ({ requestPolicy }) => requestPolicy === undefined,
      ),
      [
        { binary: rangedGrant.binary, host: rangedGrant.host, ports: residualPorts.slice(0, 16) },
        { binary: rangedGrant.binary, host: rangedGrant.host, ports: residualPorts.slice(16) },
      ],
    );

    const searchableCodexAgent = await createDedicatedAgent(`Native Codex search ${randomUUID()}`, {
      configurationId: codexConfiguration.id,
    });
    const searchableCodexId: string = searchableCodexAgent.id;
    const firstDeploy = `${base}/agents/${searchableCodexId}/deploy-first`;
    const intent = {
      key: "codex-search-source",
      expectedConfigurationId: codexConfiguration.id,
      expectedGeneration: codexConfiguration.generation,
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
    const receipt = await request("GET", recoveryPath, undefined, 200);
    assert.equal(receipt.revisionId, searchId);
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
        allowedRequests: ["/v1/responses", "/v1/alpha/search"]
          .map((path) => ({
            binary: ANY_EXECUTABLE,
            host: codexGrant.host,
            ports: codexGrant.ports,
            requestPolicy: { type: "http", method: "POST", path },
          }))
          .map((request) => ({ ...request, presentation: { header: "authorization" } })),
      },
    ]);

    assert.deepEqual(
      searchableRevision?.credentialDeployment?.networkAccessPolicy.allowed,
      searchableRevision?.credentialDeployment?.injectionPolicies[0]?.allowedRequests.map(
        ({ presentation: _presentation, ...match }) => match,
      ),
    );

    assert.ok(revision);
    assert.ok(codexRevision);
    // The already admitted default Codex Agent is the sibling using the same Source and Provider.
    // The following setup controls transport state; both Agents and immutable revisions are real.
    const siblingId = codexAgent.id;
    const siblingRevision = codexRevision;

    const slackTemplate = await request(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Slack MCP",
        mode: "static",
        destinations: [{ method: "POST", ...slack.endpoint }],
      },
      201,
    );
    const slackSource = await createStaticSource("Slack withdrawal Source", {
      connectionTemplateId: slackTemplate.id,
    });
    const twoSourceAgent = await createDedicatedAgent("Shared withdrawal claim", {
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
    });
    const twoSourcePath = `${base}/agents/${twoSourceAgent.id}`;
    await setNetworkingAdditions(twoSourceAgent.id, [grant], 1, true);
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
    const buildCredentialTarget = (
      candidate: Pick<AgentRevision, "agentId" | "servicePrincipalId" | "id">,
      name: string,
      id: string,
      uid = `controlled-${id}-uid`,
    ) => {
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
      return {
        ...target,
        metadata: { ...target.metadata, uid, resourceVersion: "1" },
        immutable: true,
        data: { sandboxId: id },
      };
    };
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
          save(buildCredentialTarget(candidate, name, id));
        }
      },
    );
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
      await deferReconcileWork(candidate);
    }
    for (const candidate of [revision, siblingRevision]) {
      await activateRevisionDirectly(candidate);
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
    const withdrawalPath = (id: string, sourceId = nativeSource.id) =>
      `${base}/agents/${id}/credential-sources/${sourceId}`;
    const deniedWithdrawal = await memberRequest(
      "POST",
      `${withdrawalPath(dedicatedId)}/withdraw`,
      undefined,
      nativeApp,
    );
    assert.equal(deniedWithdrawal.statusCode, 403, deniedWithdrawal.body);
    assert.equal(nativeTransport.actions.length, 0);
    const requested = await request(
      "POST",
      `${withdrawalPath(dedicatedId)}/withdraw`,
      undefined,
      202,
    );
    assert.equal(requested.state, "pending");
    // The sibling shares the Source but has no withdrawal of its own.
    const siblingGateway = await observeGateway(t, runtime.computeDriver);
    await expectChat(nativeApp, siblingRevision, siblingGateway.arrivals);
    siblingGateway.restore();
    nativeTransport.effectivePolicyPermissive = true;
    await withWorker(runtime, async () => {
      // The effective configuration can report admission while another rule still permits the
      // protected destination. OCC must leave withdrawal pending without detaching either Agent.
      const pending = await waitFor("a permissive effective policy attempt", async () => {
        const status = await request(
          "GET",
          `${withdrawalPath(dedicatedId)}/withdrawal`,
          undefined,
          200,
        );
        return status.state === "pending" && status.reason === "DEPENDENCY_UNAVAILABLE"
          ? status
          : undefined;
      });
      assert.equal(pending.completedAt, undefined);
      const selectChat = () =>
        nativeController.resolveAgentChat(principal.id, dedicatedId, namespaceId);
      // Only a Box binding's pending withdrawal gates chat. OpenShell keeps
      // its existing chat behavior while the model withdrawal is pending.
      assert.equal(
        (await selectChat()).revision?.id,
        revision.id,
        "a pending model withdrawal outside Box must preserve chat",
      );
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
      await request("POST", `${withdrawalPath(dedicatedId)}/withdraw`, undefined, 202);
      // Detach can persist before the supervisor confirms revocation. A pending receipt must
      // not complete withdrawal or retire the shared Provider; replay finishes when it is revoked.
      await waitFor("the pending detach receipt attempt to settle", async () => {
        if (!nativeTransport.actions.includes("receipt-pending-observed")) {
          return undefined;
        }
        const status = await request(
          "GET",
          `${withdrawalPath(dedicatedId)}/withdrawal`,
          undefined,
          200,
        );
        const attempts = await pool.query(
          `SELECT state,reason_code FROM occ.controller_work
           WHERE namespace_id=$1 AND agent_id=$2 AND revision_id=$3
             AND agent_target='credentials_withdrawn' AND state='failed_permanent'
             AND reason_code='DEPENDENCY_UNAVAILABLE'`,
          [namespaceId, dedicatedId, revision.id],
        );
        return status.state === "pending" &&
          status.reason === "DEPENDENCY_UNAVAILABLE" &&
          attempts.rowCount === 2
          ? status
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
      await request("POST", `${withdrawalPath(dedicatedId)}/withdraw`, undefined, 202);
      const revoked = await waitFor("the first Agent credential withdrawal", async () => {
        const status = await request(
          "GET",
          `${withdrawalPath(dedicatedId)}/withdrawal`,
          undefined,
          200,
        );
        return status.state === "revoked" ? status : undefined;
      });
      assert.equal(revoked.revisionId, revision.id);
      assert.equal(
        (await selectChat()).revision?.id,
        revision.id,
        "an in-place revoked model withdrawal outside Box must preserve chat",
      );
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
      assert.equal((await request("GET", boundSourcePath, undefined, 200)).state, "ready");
      assert.equal(
        (await request("GET", `${base}/agents/${dedicatedId}`, undefined, 200)).activeRevisionId,
        revision.id,
      );
      assert.equal(
        (await request("GET", `${base}/agents/${siblingId}`, undefined, 200)).activeRevisionId,
        siblingRevision.id,
      );
      assert.deepEqual([...core.secrets], custodyBeforeStop);

      // The final binding retires the Proxy-owned delivery copy while canonical Source custody remains.
      await request("POST", `${withdrawalPath(siblingId)}/withdraw`, undefined, 202);
      await waitFor("the final Agent credential withdrawal", async () => {
        const status = await request(
          "GET",
          `${withdrawalPath(siblingId)}/withdrawal`,
          undefined,
          200,
        );
        return status.state === "revoked" ? true : undefined;
      });
      assert.equal(
        await nativeTransport.client.getProvider(kubernetesNamespace, nativeProvider, t.signal),
        undefined,
      );
      assert.deepEqual([...core.secrets], custodyBeforeStop);
      await request("POST", `${base}/agents/${dedicatedId}/stop`, undefined, 202);
      const result = await waitForStopWork(dedicatedId);
      assert.equal(result.state, "succeeded", result.reason_code ?? "");
    });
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
    await request("GET", `${base}/credential-sources/${nativeSource.id}`, undefined, 200);

    await t.test("Worker honors each withdrawal requester's authority at dispatch", async () => {
      await activateRevisionDirectly(twoSourceRevision);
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

      await withWorker(runtime, async () => {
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
      });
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
      "OpenShell defers activation until the Worker withdraws a prepared direct Source",
      async (sub) => {
        const retirementClients = Reflect.get(compute, "apiClients");
        const { directRevision, directAgentId, directSourceId } = await (async () => {
          assert.ok(Reflect.set(compute, "apiClients", admissionClients));
          try {
            const recheckModelSource = await createStaticSource("Direct recheck model Source", {
              config: { provider_preset: "openai" },
            });
            const modelSourceId: string = recheckModelSource.id;
            const directTemplate = await request(
              "POST",
              "/connection-templates",
              {
                namespaceId,
                displayName: "Direct Files Recheck API",
                mode: "static",
                destinations: [
                  { host: "api.openai.com", port: 443, path: "/v1/files/**", method: "GET" },
                ],
              },
              201,
            );
            const directSource = await createStaticSource("Direct recheck static Source", {
              connectionTemplateId: directTemplate.id,
            });
            const directAgent = await request(
              "POST",
              `${base}/agents`,
              {
                name: `Direct recheck Agent ${randomUUID()}`,
                configurationId,
                executionMode: "dedicated",
                harnessAuth: { method: "credential_source", sourceId: modelSourceId },
                credentialSources: [
                  { sourceId: modelSourceId },
                  { sourceId: directSource.id, environment: "DIRECT_FILES_TOKEN" },
                ],
              },
              201,
            );
            await setNetworkingAdditions(
              directAgent.id,
              [installation.sandboxNetworkPolicyCeiling[0]!],
              1,
              true,
            );
            const deployed = await request(
              "POST",
              `${base}/agents/${directAgent.id}/deploy`,
              {},
              202,
            );
            const revision = await state.read((view) =>
              view.revisions.findRevision(namespaceId, directAgent.id, deployed.id),
            );
            return {
              directRevision: revision,
              directAgentId: directAgent.id as string,
              directSourceId: directSource.id as string,
            };
          } finally {
            assert.ok(Reflect.set(compute, "apiClients", retirementClients));
          }
        })();
        assert.ok(directRevision?.credentialDeployment);
        const modelBinding = directRevision.credentialDeployment.bindings.find(
          ({ consumer }) => consumer.kind === "model",
        );
        const directBinding = directRevision.credentialDeployment.bindings.find(
          ({ consumer }) => consumer.kind === "credential_source",
        );
        assert.ok(modelBinding && directBinding);
        const modelProvider = openShellCredentialProviderName(modelBinding);
        const directProvider = openShellCredentialProviderName(directBinding);

        // Seed an idle OpenShell Sandbox (no attached Providers yet) and the matching Kubernetes
        // credential target ConfigMap, then mark the revision active so the queued reconcile pass
        // exercises repairActiveRevision -> configureCredentialDeployment -> activateRevision.
        const directSandboxId = "controlled-direct-recheck-sandbox";
        const directTargetName = `credential-target-${digest(directAgentId)}-rev-${digest(directRevision.id)}`;
        stopTransport.objects.set(
          stopTransport.key("ConfigMap", directTargetName),
          buildCredentialTarget(
            directRevision,
            directTargetName,
            directSandboxId,
            "controlled-direct-recheck-target",
          ),
        );
        const directSandboxName = sandbox.harnessResource!({
          namespace: placedNamespace,
          revision: directRevision,
        }).resourceName;
        nativeTransport.seedSandbox(directRevision, directSandboxName, directSandboxId, []);
        await activateRevisionDirectly(directRevision);

        const directAgentPath = `${base}/agents/${directAgentId}`;
        const directWithdrawalPath = `${directAgentPath}/credential-sources/${directSourceId}`;
        let preparePass = 0;
        let firstReconcile: Readonly<Record<string, unknown>> | undefined;

        // Compose a dedicated OpenShell runtime for this subtest so the Proxy's
        // sourceVersionResolver binds to this Worker's live PostgreSQL pool rather than
        // an earlier subtest's closed Worker pool.
        const recheckRuntime = await loadSelectedOpenShellAgentInstallation(sub, {
          installation,
          computeId: controller.selectedDriver("compute").id,
          tokenServiceId: "occ",
          core,
          gatewayClient: nativeTransport.client,
        });
        assert.ok(Reflect.set(recheckRuntime.computeDriver, "apiClients", retirementClients));

        const k8sCompute = recheckRuntime.computeDriver;
        assert.ok(k8sCompute instanceof KubernetesComputeDriver);
        sub.mock.method(k8sCompute, "preflight", async () => ({ warnings: [] }));
        sub.mock.method(k8sCompute, "observeRevision", async () => ({
          state: "running" as const,
        }));
        const activate = sub.mock.method(k8sCompute, "activateRevision", async () => {});
        sub.mock.method(
          k8sCompute,
          "prepareRevision",
          async (candidate: Readonly<AgentRevision>, context?: ComputeRevisionContext) => {
            assert.equal(candidate.id, directRevision.id);
            assert.ok(context?.configureCredentialDeployment);
            preparePass += 1;
            const configured = await context.configureCredentialDeployment(
              {
                targetRef: {
                  namespaceId,
                  agentId: directAgentId,
                  revisionId: directRevision.id,
                  sandboxId: directSandboxId,
                },
                configurationId: directRevision.configurationId,
              },
              AbortSignal.timeout(10_000),
            );
            if (preparePass === 1) {
              // Pass 1 prepared both model and direct Providers on the Sandbox.
              assert.deepEqual(
                configured.credentialProjections.map(({ bindingRef }) => bindingRef).sort(),
                [directBinding.bindingRef, modelBinding.bindingRef].sort(),
              );
              assert.deepEqual(
                [
                  ...((nativeTransport.sandbox(directSandboxName)!.spec as Wire)
                    .providers as string[]),
                ].sort(),
                [directProvider, modelProvider].sort(),
              );
              const requested = await request(
                "POST",
                `${directWithdrawalPath}/withdraw`,
                undefined,
                202,
              );
              assert.equal(requested.state, "pending");
              // This Agent's reconcile still owns its claim. Only the queued withdrawal
              // can detach the Provider after the current pass gives up that claim.
              assert.equal(requested.withdrawalInProgress, true);
            } else {
              // Pass 2 starts after directSource is already confirmed revoked, so preparation
              // omits directSource from preparedSourceIds and allows maintenance of the model route.
              assert.deepEqual(
                configured.credentialProjections.map(({ bindingRef }) => bindingRef),
                [modelBinding.bindingRef],
              );
            }
            return {
              namespaceId,
              agentId: directAgentId,
              revisionId: directRevision.id,
              ready: true,
            };
          },
        );

        const reconcileKey = `agent_revision:${directRevision.id}:reconcile`;
        await withWorker(
          recheckRuntime,
          async () => {
            // Pass 1 must refuse activation because directSource was prepared in this pass.
            const firstPass = await waitFor(
              "reconcile refusal while direct withdrawal is pending",
              () => firstReconcile,
            );
            assert.equal(firstPass.outcome, "pending");
            assert.equal(firstPass.code, "REVISION_FINALIZATION_INCOMPLETE");
            assert.equal(firstPass.cause, "DependencyUnavailableError");
            assert.equal(firstPass.activations, 0, "pending withdrawal must block activation");

            // After reconcile yields its claim, the withdrawal Worker reduces the Sandbox
            // policy, detaches the direct Provider and records the confirmed withdrawal.
            await waitUntil("confirmed withdrawal by the Worker", async () => {
              const status = await request(
                "GET",
                `${directWithdrawalPath}/withdrawal`,
                undefined,
                200,
              );
              return status.state === "revoked" && !status.withdrawalInProgress;
            });
            assert.deepEqual(
              (nativeTransport.sandbox(directSandboxName)!.spec as Wire).providers,
              [modelProvider],
              "OpenShell withdrawal must detach the direct Provider while retaining model",
            );
            assert.equal(
              await nativeTransport.client.getProvider(
                kubernetesNamespace,
                directProvider,
                sub.signal,
              ),
              undefined,
              "detached unused direct Provider copy must be retired",
            );

            // Expedite the normal retry if it has not already started.
            await pool.query(
              `UPDATE occ.controller_work SET available_at=clock_timestamp()
               WHERE namespace_id=$1 AND agent_id=$2 AND idempotency_key=$3 AND state='queued'`,
              [namespaceId, directAgentId, reconcileKey],
            );
            await waitForReconcileWork(
              directAgentId,
              directRevision.id,
              "Pass 2 activation after direct Source was revoked before preparation",
            );
            assert.equal(preparePass, 2);
            assert.equal(activate.mock.callCount(), 1);
          },
          2,
          undefined,
          undefined,
          (event) => {
            if (event.event === "worker.completed" && event.workId === reconcileKey) {
              firstReconcile ??= { ...event, activations: activate.mock.callCount() };
            }
          },
        );
      },
    );

    for (const [timing, title] of [
      [
        "before-resolution",
        "OpenShell preserves Source operate IAM refusal during static Provider resolution and persists authorization_denial",
      ],
      [
        "during-auth",
        "OpenShell rechecks Source operate before activation after revocation during Provider authentication",
      ],
      [
        "unchanged",
        "OpenShell activates with unchanged Source operate after Provider authentication",
      ],
    ] as const) {
      await t.test(title, async (sub) => {
        const retirementClients = Reflect.get(compute, "apiClients");
        const { iamRevision, iamAgentId, directSourceId } = await (async () => {
          assert.ok(Reflect.set(compute, "apiClients", admissionClients));
          try {
            const iamModelSource = await createStaticSource(`OpenShell IAM model ${timing}`, {
              config: { provider_preset: "openai" },
            });
            const modelSourceId: string = iamModelSource.id;
            const iamDirectTemplate = await request(
              "POST",
              "/connection-templates",
              {
                namespaceId,
                displayName: `OpenShell IAM Direct API ${timing}`,
                mode: "static",
                destinations: [
                  { host: "api.openai.com", port: 443, path: "/v1/files/**", method: "GET" },
                ],
              },
              201,
            );
            const iamDirectSource = await createStaticSource(`OpenShell IAM direct ${timing}`, {
              connectionTemplateId: iamDirectTemplate.id,
            });
            const iamAgent = await request(
              "POST",
              `${base}/agents`,
              {
                name: `OpenShell IAM refusal Agent ${randomUUID()}`,
                configurationId,
                executionMode: "dedicated",
                harnessAuth: { method: "credential_source", sourceId: modelSourceId },
                credentialSources: [
                  { sourceId: modelSourceId },
                  { sourceId: iamDirectSource.id, environment: "DIRECT_IAM_FILES_TOKEN" },
                ],
              },
              201,
            );
            await setNetworkingAdditions(
              iamAgent.id,
              [installation.sandboxNetworkPolicyCeiling[0]!],
              1,
              true,
            );
            const deployed = await request("POST", `${base}/agents/${iamAgent.id}/deploy`, {}, 202);
            const revision = await state.read((view) =>
              view.revisions.findRevision(namespaceId, iamAgent.id, deployed.id),
            );
            return {
              iamRevision: revision,
              iamAgentId: iamAgent.id as string,
              directSourceId: iamDirectSource.id as string,
            };
          } finally {
            assert.ok(Reflect.set(compute, "apiClients", retirementClients));
          }
        })();
        assert.ok(iamRevision?.credentialDeployment);
        const directBinding = iamRevision.credentialDeployment.bindings.find(
          ({ consumer }) => consumer.kind === "credential_source",
        );
        assert.ok(directBinding);
        const directProvider = openShellCredentialProviderName(directBinding);

        const initialBindings = await state.read((view) =>
          view.iamPolicy.listAccessBindings(namespaceId),
        );
        const directOperateBinding = initialBindings.find(
          (binding) =>
            binding.subjectKind === "identity" &&
            binding.subjectId === iamRevision.servicePrincipalId &&
            binding.resourceKind === "credential_source" &&
            binding.resourceId === directSourceId,
        );
        assert.ok(
          directOperateBinding,
          "expected Native IAM operate binding for the Agent ServicePrincipal on directSource",
        );

        const iamSandboxId = `controlled-openshell-iam-${timing}`;
        const iamTargetName = `credential-target-${digest(iamAgentId)}-rev-${digest(iamRevision.id)}`;
        stopTransport.objects.set(
          stopTransport.key("ConfigMap", iamTargetName),
          buildCredentialTarget(iamRevision, iamTargetName, iamSandboxId),
        );
        const iamSandboxName = sandbox.harnessResource!({
          namespace: placedNamespace,
          revision: iamRevision,
        }).resourceName;
        nativeTransport.seedSandbox(iamRevision, iamSandboxName, iamSandboxId, []);
        await activateRevisionDirectly(iamRevision);

        const iamRuntime = await loadSelectedOpenShellAgentInstallation(sub, {
          installation,
          computeId: controller.selectedDriver("compute").id,
          tokenServiceId: "occ",
          core,
          gatewayClient: nativeTransport.client,
        });
        assert.ok(Reflect.set(iamRuntime.computeDriver, "apiClients", retirementClients));

        const k8sCompute = iamRuntime.computeDriver;
        assert.ok(k8sCompute instanceof KubernetesComputeDriver);
        sub.mock.method(k8sCompute, "preflight", async () => ({ warnings: [] }));
        sub.mock.method(k8sCompute, "observeRevision", async () => ({
          state: "running" as const,
        }));
        const activate = sub.mock.method(k8sCompute, "activateRevision", async () => {});

        const resolvedSources: string[] = [];
        const baseResolveCredential = OCCTokenServiceDriver.prototype.resolveCredential;
        sub.mock.method(
          OCCTokenServiceDriver.prototype,
          "resolveCredential",
          async function (
            this: OCCTokenServiceDriver,
            input: Parameters<typeof baseResolveCredential>[0],
            signal: AbortSignal,
          ) {
            resolvedSources.push(input.sourceRef.id);
            return baseResolveCredential.call(this, input, signal);
          },
        );

        let revokedOperate = false;
        const revoke = async () => {
          await request(
            "DELETE",
            `${base}/iam/access-bindings/${directOperateBinding.id}`,
            undefined,
            204,
          );
          revokedOperate = true;
        };
        let releaseBearer: (() => Promise<void>) | undefined;
        if (timing === "before-resolution") {
          // Remove the grant after profile import and immediately before resolveCredential.
          const importProfile = nativeTransport.client.importProviderProfile.bind(
            nativeTransport.client,
          );
          sub.mock.method(
            nativeTransport.client,
            "importProviderProfile",
            async (...args: Parameters<typeof importProfile>) => {
              const imported = await importProfile(...args);
              if (!revokedOperate && args[1].id === directProvider) {
                await revoke();
              }
              return imported;
            },
          );
        } else {
          // Only this Provider uses the bearer file. All calls still use the production client
          // and the same gRPC peer. The Worker has handed off preparation before this read.
          const path = join(await temporaryDirectory(sub, "openshell-iam-"), "bearer");
          execFileSync("mkfifo", ["-m", "600", path]);
          const gated = new GrpcOpenShellGatewayClient({
            endpoint: nativeTransport.endpoint,
            auth: { mode: "bearerTokenFile", path },
          });
          sub.after(() => gated.close());
          const create = nativeTransport.client.createProvider.bind(nativeTransport.client);
          let pauseNext = true;
          sub.mock.method(
            nativeTransport.client,
            "createProvider",
            (...args: Parameters<typeof create>) => {
              if (!pauseNext || args[0].name !== directProvider) {
                return create(...args);
              }
              pauseNext = false;
              return gated.createProvider(...args);
            },
          );
          releaseBearer = async () => {
            let writer: number | undefined;
            try {
              // The nonblocking open proves a reader is present. Keep the writer off the
              // thread pool, whose only available thread may be waiting in the SDK read.
              writer = await waitFor("OpenShell Provider bearer read", () => {
                try {
                  return openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
                } catch (error) {
                  if (error instanceof Error && "code" in error && error.code === "ENXIO") {
                    return undefined;
                  }
                  throw error;
                }
              });
              assert.equal(
                await nativeTransport.client.getProvider(
                  kubernetesNamespace,
                  directProvider,
                  sub.signal,
                ),
                undefined,
              );
              if (timing === "during-auth") {
                await revoke();
              }
              writeFileSync(writer, "fixture-bearer");
            } finally {
              if (writer !== undefined) {
                closeSync(writer);
              } else {
                // A reader can start just after the last failed probe. Unblock it and leave
                // an empty file for later reads so Worker shutdown can finish without a token.
                const rescue = openSync(path, constants.O_RDWR | constants.O_NONBLOCK);
                try {
                  writeFileSync(`${path}.stub`, "", { mode: 0o600, flag: "wx" });
                  renameSync(`${path}.stub`, path);
                } finally {
                  closeSync(rescue);
                }
              }
            }
          };
        }

        sub.mock.method(
          k8sCompute,
          "prepareRevision",
          async (candidate: Readonly<AgentRevision>, context?: ComputeRevisionContext) => {
            assert.equal(candidate.id, iamRevision.id);
            assert.ok(context?.configureCredentialDeployment);
            await context.configureCredentialDeployment(
              {
                targetRef: {
                  namespaceId,
                  agentId: iamAgentId,
                  revisionId: iamRevision.id,
                  sandboxId: iamSandboxId,
                },
                configurationId: iamRevision.configurationId,
              },
              AbortSignal.timeout(10_000),
            );
            return {
              namespaceId,
              agentId: iamAgentId,
              revisionId: iamRevision.id,
              ready: true,
            };
          },
        );

        const reconcileKey = `agent_revision:${iamRevision.id}:reconcile`;
        const passCompleted: Readonly<Record<string, unknown>>[] = [];
        await withWorker(
          iamRuntime,
          async () => {
            await releaseBearer?.();
            if (timing === "unchanged") {
              await waitForReconcileWork(
                iamAgentId,
                iamRevision.id,
                "OpenShell activation with the original grant",
              );
              assert.equal(activate.mock.callCount(), 1);
              assert.ok(
                (
                  (nativeTransport.sandbox(iamSandboxName)!.spec as Wire).providers as string[]
                ).includes(directProvider),
              );
              return;
            }
            const settled = await waitFor(
              "OpenShell static Provider resolution IAM denial",
              async () => {
                const { rows } = await pool.query<{ state: string; reason_code: string | null }>(
                  "SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND idempotency_key=$3",
                  [namespaceId, iamAgentId, reconcileKey],
                );
                return rows[0]?.state === "failed_permanent" ? rows[0] : undefined;
              },
            );
            assert.ok(revokedOperate);
            assert.equal(settled.state, "failed_permanent");
            assert.equal(
              settled.reason_code,
              "AUTHORIZATION_DENIED",
              "Source operate refusal must retain its IAM classification",
            );
            const completed = await waitFor("OpenShell Source operate denial completion", () =>
              passCompleted.find(
                (event) => event.event === "worker.completed" && event.workId === reconcileKey,
              ),
            );
            assert.equal(completed.outcome, "permanent");
            assert.equal(completed.code, "AUTHORIZATION_DENIED");
            assert.equal(
              resolvedSources.includes(directSourceId),
              timing === "during-auth",
              "only the late revocation happens after direct Source resolution",
            );
            // A handoff already in progress may have reached the peer. Only the earlier
            // refusal, before reading the Source, proves that no copy could have been made.
            if (timing === "before-resolution") {
              assert.equal(
                await nativeTransport.client.getProvider(
                  kubernetesNamespace,
                  directProvider,
                  sub.signal,
                ),
                undefined,
                "refused direct Provider must not be created on OpenShell Gateway",
              );
              assert.equal(
                (
                  (nativeTransport.sandbox(iamSandboxName)!.spec as Wire).providers as string[]
                ).includes(directProvider),
                false,
                "refused direct Provider must not be attached to the Sandbox",
              );
            }
            assert.equal(activate.mock.callCount(), 0);

            const auditEvents = await state.transact((unit) => unit.audit.list());
            const denial = auditEvents.find(
              (event) =>
                event.kind === "authorization_denial" &&
                event.namespaceId === namespaceId &&
                event.details?.revisionId === iamRevision.id &&
                event.authorization?.principalId === iamRevision.servicePrincipalId &&
                event.authorization?.action === "operate" &&
                event.authorization?.resource.kind === "credential_source" &&
                event.authorization?.resource.namespaceId === namespaceId &&
                event.authorization?.resource.id === directSourceId,
            );
            assert.ok(
              denial,
              `expected persisted authorization_denial for ${iamRevision.servicePrincipalId} operate on ${directSourceId}`,
            );
          },
          2,
          undefined,
          undefined,
          (event) => {
            passCompleted.push(event);
          },
        );
      });
    }

    type StockBoxGrant = {
      profile: "openai-responses";
      agentId: string;
      sourceId: string;
      allowRepositoryAccess?: boolean;
    };
    const stockBoxInstallation = (
      options: {
        arch?: "arm64" | "amd64";
        namespace?: string;
        agentGrants?: StockBoxGrant[];
        stockLauncher?: boolean;
        providerHarness?: "pod-spec" | "private-status";
        sandboxNetworkPolicyCeiling?: typeof installation.sandboxNetworkPolicyCeiling;
        endpoints?: readonly { readonly host: string; readonly ports: readonly number[] }[];
      } = {},
    ) => {
      const {
        arch = "arm64",
        namespace = kubernetesNamespace,
        agentGrants,
        stockLauncher = true,
        providerHarness,
        sandboxNetworkPolicyCeiling = [],
        endpoints,
      } = options;
      const box = boxSelection(stockLauncher ? namespace : undefined, arch);
      return {
        ...installation,
        backend: [],
        sandboxNetworkPolicyCeiling,
        drivers: {
          ...installation.drivers,
          ...(providerHarness && {
            compute: {
              ...installation.drivers.compute,
              configuration: {
                ...installation.drivers.compute.configuration,
                network: {
                  ...installation.drivers.compute.configuration.network,
                  providerHarness: { mode: "namespace" as const, port: 18790 },
                  ...(providerHarness === "private-status" && {
                    pluginStatusProxySourceCidrs: ["10.42.0.1/32"],
                  }),
                },
              },
            },
          }),
          sandbox: {
            id: "strands-box-sandbox",
            configuration: stockLauncher
              ? {
                  ...box,
                  kubernetes: {
                    ...box.kubernetes,
                    stockLauncher: { namespace, ...(agentGrants && { agentGrants }) },
                  },
                  ...(endpoints ? { policy: { network: { endpoints } } } : {}),
                }
              : box,
          },
        },
      };
    };
    const mountStockBox = async (
      context: TestContext,
      config: ReturnType<typeof stockBoxInstallation>,
      clients: unknown = admissionClients,
      oauthIssuer?: ReturnType<typeof fixtureOAuthIssuer>,
    ) => {
      const drivers = await loadInstallationFile(context, config);
      assert.ok(drivers?.sandboxDriver);
      assert.ok(Reflect.set(drivers.computeDriver, "apiClients", clients));
      const boxed = selectedController(drivers, undefined, oauthIssuer);
      const boxOwner = await installTokenServiceDriver(boxed, withCustody(drivers), state);
      assert.ok(boxOwner);
      return { drivers, controller: boxed, owner: boxOwner, app: createApp(boxed) };
    };
    const assertRefusedBoxDeploy = async (
      targetAgent: { id: string; servicePrincipalId: string },
      selectedApp: typeof nativeApp,
      sourceId = nativeSource.id,
    ) => {
      const before = await deploymentEffects(sourceId, targetAgent);
      const refused = await inject(
        "POST",
        `${base}/agents/${targetAgent.id}/deploy`,
        {},
        selectedApp,
      );
      assert.equal(refused.statusCode, 409, refused.body);
      assert.deepEqual(await deploymentEffects(sourceId, targetAgent), before);
      return refused.json().error;
    };

    await t.test(
      "only the approved saved Agent can deploy a whole-Agent Responses Source",
      async (subtest) => {
        // At first install neither ID exists. Enroll through the stock API with an unused
        // launcher namespace, no grant and no repository access.
        const bootstrap = await mountStockBox(
          subtest,
          stockBoxInstallation({ namespace: "stock-bootstrap" }),
        );
        bootstrap.controller.installPluginDrivers([new OCCPluginDriver()]);
        const model = await createStaticSource(
          "First Box model",
          { config: { provider_preset: "openai" } },
          bootstrap.app,
        );
        assert.equal(model.state, "ready");
        const draft = () =>
          createDedicatedAgent(
            `Box Codex ${randomUUID()}`,
            { configurationId: codexConfiguration.id, sourceId: model.id },
            bootstrap.app,
          );
        const approved = await draft();
        const assertStopped = async () => {
          const saved = await state.read((view) => view.agents.findAgent(namespaceId, approved.id));
          assert.equal(saved?.desiredRuntimeState, "stopped");
          assert.equal(saved?.activeRevisionId, undefined);
        };
        const other = await draft();
        await assertStopped();
        const missing = await assertRefusedBoxDeploy(approved, bootstrap.app, model.id);
        assert.equal(
          missing.message,
          "The selected Sandbox and Credential Proxy have no qualified staged credential enforcement.",
        );
        await assertStopped();

        // The real namespace and Agent alone are insufficient if the grant names another Source.
        const wrong = await mountStockBox(
          subtest,
          stockBoxInstallation({
            agentGrants: [
              { profile: "openai-responses", agentId: approved.id, sourceId: nativeSource.id },
            ],
          }),
        );
        const mismatch = await assertRefusedBoxDeploy(approved, wrong.app, model.id);
        assert.match(mismatch.message, /Staged Strands Box requires the configured Agent/);
        await assertStopped();
        const agentGrant: StockBoxGrant = {
          profile: "openai-responses",
          agentId: approved.id,
          sourceId: model.id,
        };
        const stagedConfig = (overrides: Parameters<typeof stockBoxInstallation>[0] = {}) =>
          stockBoxInstallation({ agentGrants: [agentGrant], ...overrides });
        await assert.rejects(
          loadInstallationFile(
            subtest,
            stagedConfig({ sandboxNetworkPolicyCeiling: [codexGrant] }),
          ),
          /no additional network grants/,
        );
        const box = await mountStockBox(subtest, stagedConfig());
        await assertRefusedBoxDeploy(other, box.app, model.id);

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
        const selected = await inject("POST", `${approvedPath}/deploy`, {}, box.app);
        assert.equal(selected.statusCode, 409, selected.body);
        const cleared = await request(
          "PATCH",
          approvedPath,
          { configurationId: approved.configurationId, repositoryAccess: empty },
          200,
          box.app,
        );
        assert.deepEqual(cleared.repositoryAccess, empty);
        const deployed = await request("POST", `${approvedPath}/deploy`, {}, 202, box.app);
        const revision = await box.controller.transact((unit) =>
          unit.revisions.findRevision(namespaceId, approved.id, deployed.id),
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
          {
            bindingRef: "model",
            allowedRequests: allowed.map((request) => ({
              ...request,
              presentation: { header: "authorization" },
            })),
          },
        ]);
        const ref = {
          sourceRef: revision.credentialDeployment!.bindings[0]!.sourceRef,
          tokenServiceInstanceId: instanceId,
        };
        assert.deepEqual(ref.sourceRef, { kind: "credential_source", namespaceId, id: model.id });
        const initial = (await box.owner.resolveCredential(ref, t.signal)).version;
        assert.ok(initial);
        const rotation = await inject(
          "PATCH",
          `${base}/credential-sources/${model.id}`,
          { secret: randomUUID() },
          box.app,
        );
        assert.equal(rotation.statusCode, 409, rotation.body);
        assert.equal((await box.owner.resolveCredential(ref, t.signal)).version, initial);
        // Simulate loss of the retained target after activation. Withdrawal
        // alone cannot prove that this execution retired. The real Stop path
        // must inspect the exact scope and close the pending row once.
        await deferReconcileWork(revision);
        await activateRevisionDirectly(revision);
        assert.ok(
          Reflect.set(box.drivers.computeDriver, "apiClients", Reflect.get(compute, "apiClients")),
        );
        const next = await createStaticSource(
          "Replacement model",
          { config: { provider_preset: "openai" } },
          box.app,
        );
        // A saved draft selects the next deployment. Maintenance still authorizes the
        // active revision before asking Compute to inspect its (here, missing) target.
        await request(
          "PATCH",
          approvedPath,
          {
            configurationId: approved.configurationId,
            harnessAuth: { method: "credential_source", sourceId: next.id },
            credentialSources: [{ sourceId: next.id }],
          },
          200,
          box.app,
        );
        const refusedDraft = await inject("POST", `${approvedPath}/deploy`, {}, box.app);
        assert.equal(refusedDraft.statusCode, 409, refusedDraft.body);
        const queue = new PostgresWorkQueue(pool);
        agentGrant.sourceId = next.id;
        const changedGrant = await loadInstallationFile(subtest, stagedConfig());
        assert.ok(changedGrant);
        assert.ok(
          Reflect.set(changedGrant.computeDriver, "apiClients", Reflect.get(compute, "apiClients")),
        );
        for (const [index, drivers] of [box.drivers, changedGrant].entries()) {
          const maintenanceKey = `agent_revision:${revision.id}:maintenance:${index}`;
          await queue.enqueue({
            idempotencyKey: maintenanceKey,
            namespaceId,
            agentId: approved.id,
            revisionId: revision.id,
            actorId: principal.id,
          });
          const prepare = t.mock.method(drivers.computeDriver, "prepareRevision");
          try {
            await withWorker(drivers, async () => {
              await waitFor("maintenance to settle", async () => {
                const work = await queue.findWork(maintenanceKey);
                return work && work.state !== "queued" && work.state !== "claimed"
                  ? work
                  : undefined;
              });
              const call = prepare.mock.calls.find(
                ({ arguments: [saved] }) => saved.id === revision.id,
              );
              if (drivers === changedGrant) {
                assert.equal(
                  call,
                  undefined,
                  "a grant for the draft must not authorize the serving revision",
                );
                return;
              }
              assert.ok(call, "the serving grant must let maintenance reach Compute");
              assert.deepEqual(call.arguments[0].harnessAuth, revision.harnessAuth);
              assert.equal(call.arguments[1]?.existingHarnessOnly, true);
            });
          } finally {
            prepare.mock.restore();
          }
        }
        const selectChat = () =>
          box.controller.resolveAgentChat(principal.id, approved.id, namespaceId);
        assert.equal((await selectChat()).revision?.id, revision.id);
        const gateway = await observeGateway(subtest, box.drivers.computeDriver);
        await expectChat(box.app, revision, gateway.arrivals);
        const beforeWithdrawal = [...gateway.arrivals];
        const withdrawal = await request(
          "POST",
          `${withdrawalPath(approved.id, model.id)}/withdraw`,
          undefined,
          202,
          box.app,
        );
        assert.equal(withdrawal.state, "pending");
        // The Worker is offline. OCC must already deny a new model turn
        // before routing any bytes to the still-running Gateway.
        assert.equal((await selectChat()).revision, undefined);
        const denied = await inject(
          "POST",
          `/agents/${approved.id}/chat`,
          { messages: [{ role: "user", content: "Hello" }] },
          box.app,
        );
        assert.equal(denied.statusCode, 503, denied.body);
        assert.equal(denied.json().error.code, "DEPENDENCY_UNAVAILABLE");
        assert.deepEqual(gateway.arrivals, beforeWithdrawal);
        gateway.restore();
        await withWorker(box.drivers, async () => {
          const row = () =>
            state.read((view) =>
              view.credentialSources.findCredentialWithdrawal(namespaceId, revision.id, model.id),
            );
          const pending = await waitFor("a retirement refusal", async () => {
            const status = await row();
            return status?.lastReason ? status : undefined;
          });
          assert.equal(pending.state, "pending");
          assert.equal(pending.lastReason, "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT");
          assert.equal(pending.completedAt, undefined);
          await request("POST", `${approvedPath}/stop`, undefined, 202, box.app);
          await waitUntil(
            "Box withdrawal closed by confirmed Stop",
            async () => (await row())?.state === "revoked",
          );
          assert.equal((await row())?.lastReason, "WITHDRAWAL_REVISION_RETIRED");
          // Revocation follows a confirmed Stop, so no chat endpoint returns.
          assert.equal((await selectChat()).revision, undefined);
        });
        agentGrant.agentId = other.id;
        const replacement = await loadInstallationFile(subtest, stagedConfig());
        assert.ok(replacement?.sandboxDriver);
        assert.throws(
          () => replacement.computeDriver.validateExecutionAdmission!(revision, "stored"),
          DependencyUnavailableError,
        );
        // A rollout that changed the grant too soon can still have immutable
        // workload inputs for the previous Source in its tenant.
        const retained = {
          metadata: { name: "previous-target" },
          data: { "workload.json": JSON.stringify({ stockStaged: { sourceId: model.id } }) },
        };
        Reflect.set(
          replacement.sandboxDriver,
          "observer",
          Promise.resolve({ list: async () => ({ items: [retained] }) }),
        );
        const changed = selectedController(replacement);
        await installTokenServiceDriver(changed, withCustody(replacement), state);
        const changedApp = createApp(changed);
        const rotate = (id: string) =>
          inject("PATCH", `${base}/credential-sources/${id}`, { secret: randomUUID() }, changedApp);
        const stale = await rotate(model.id);
        assert.equal(stale.statusCode, 409, stale.body);
        assert.equal((await box.owner.resolveCredential(ref, t.signal)).version, initial);
        const unrelated = await rotate(agentGrant.sourceId);
        assert.equal(unrelated.statusCode, 200, unrelated.body);
      },
    );

    await t.test(
      "AMD64 rejects a Strands Box installation without the stock launcher",
      async (subtest) => {
        await assert.rejects(
          loadInstallationFile(
            subtest,
            stockBoxInstallation({ arch: "amd64", stockLauncher: false }),
          ),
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
      },
    );

    for (const { mode, name } of [
      {
        mode: "pod-spec",
        name: "stock AMD64 Strands Box admits, provisions and activates twice without private status",
      },
      {
        mode: "private-status",
        name: "stock AMD64 Strands Box binds the saved node before the routed replacement Gateway starts",
      },
    ] as const) {
      await t.test(name, async (subtest) => {
        // Rotate only this case's Source. Other Agents still use nativeSource.
        const model =
          mode === "pod-spec"
            ? await createStaticSource("Box AMD64 model", { config: { provider_preset: "openai" } })
            : nativeSource;
        const createCodexAgent = () =>
          createDedicatedAgent(`Box AMD64 Codex ${randomUUID()}`, {
            configurationId: codexConfiguration.id,
            sourceId: model.id,
          });
        const approved = await createCodexAgent();
        const box = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            providerHarness: mode,
            agentGrants: [
              { profile: "openai-responses", agentId: approved.id, sourceId: model.id },
            ],
          }),
        );
        const replacement = mode === "pod-spec" ? randomUUID() : undefined;
        const updateModel = async (secret: string) =>
          remember(
            await inject("PATCH", `${base}/credential-sources/${model.id}`, { secret }, box.app),
          );
        const assertUpdateRefused = async (secret: string) => {
          const writes = core.calls.replaceNamespacedSecret;
          const refused = await updateModel(secret);
          assert.equal(refused.statusCode, 409);
          const { code, message } = refused.json().error;
          assert.ok(code === "RESOURCE_CONFLICT");
          assert.ok(message === "Stop the approved Agent before replacing this static credential.");
          assert.equal(core.calls.replaceNamespacedSecret, writes);
        };
        if (replacement) {
          material.push(replacement);
          await assertRefusedBoxDeploy(await createCodexAgent(), box.app, model.id);
        }

        type Harness = Awaited<ReturnType<typeof attachStagedBoxKubernetesHarness>>;
        const deployAndStop = async (previous?: Harness) => {
          const deployed = await request(
            "POST",
            `${base}/agents/${approved.id}/deploy`,
            {},
            202,
            box.app,
          );
          const revision = await box.controller.transact((unit) =>
            unit.revisions.findRevision(namespaceId, approved.id, deployed.id),
          );
          assert.ok(revision);
          assert.deepEqual(revision.executionAdmission, { version: 8, mode: "standalone" });

          const harness = await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject,
            placedNamespace,
            agentId: approved.id,
            revision,
            core,
            ...(previous && { retainedObjects: previous.retainedObjects }),
          });

          await withWorker(
            box.drivers,
            async () => {
              await waitForReconcileWork(
                approved.id,
                revision.id,
                "AMD64 Strands Box Agent to activate",
              );
              assert.equal(
                (await request("GET", `${base}/agents/${approved.id}`, undefined, 200, box.app))
                  .activeRevisionId,
                revision.id,
              );
              assert.equal(
                (await box.controller.resolveAgentChat(principal.id, approved.id, namespaceId))
                  .revision?.id,
                revision.id,
              );

              if (mode === "private-status") {
                // The first pairing applies on a running Gateway. Its replacement must
                // start with the saved device already bound to the new revision.
                const expected = { revisionId: revision.id, deviceId: "node-1" };
                assert.deepEqual(harness.firstGatewayStart(), {
                  atStart: previous ? expected : undefined,
                  current: expected,
                });
              } else {
                assert.equal(harness.firstGatewayStart(), "pod-spec");
              }

              const deployment = harness.getObject<V1Deployment>("Deployment", harness.harnessName);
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

              const config = harness.getObject<V1ConfigMap>("ConfigMap", harness.harnessName);
              assert.equal(config?.immutable, true);
              const boxToml = config?.data?.["box.toml"] ?? "";
              assert.ok(
                boxToml.includes(
                  'exec = ["/usr/bin/tini", "/usr/bin/env", "/usr/local/bin/node", "/usr/lib/x86_64-linux-gnu", "/app/node_modules", "/opt/oce/runtime"]\n',
                ),
              );
              assert.doesNotMatch(boxToml, /aarch64|lib64/u);

              const release = harness.getObject<V1ConfigMap>(
                "ConfigMap",
                `${harness.harnessName}-release`,
              );
              assert.equal(release?.immutable, true);
              const releaseData = JSON.parse(release?.data?.release ?? "{}") as {
                sandboxId: string;
                podUid: string;
                configurationId: string;
                configHash: string;
                policyHash: string;
              };
              assert.equal(releaseData.sandboxId, deployment.metadata?.uid);
              assert.equal(releaseData.podUid, harness.podUid);
              assert.equal(releaseData.configurationId, revision.configurationId);
              assert.equal(releaseData.configHash, sha256Hex(boxToml));
              assert.equal(releaseData.policyHash, sha256Hex(config?.data?.["policy.dw"] ?? ""));

              const path = `${base}/agents/${approved.id}`;
              const held = mode === "pod-spec" && !previous ? harness.holdPodOnDelete() : undefined;
              const material = `${harness.harnessName}-material`;
              const staged = harness.getObject<V1Secret>("Secret", material);
              const materialUid = staged?.metadata?.uid;
              let firstStopId: string | undefined;
              try {
                if (replacement && !previous) {
                  await assertUpdateRefused(replacement);
                }
                if (replacement && previous) {
                  // Read the new Pod's staged delivery independently of the owner's current value.
                  assert.equal(staged?.immutable, true);
                  assert.equal(staged?.metadata?.ownerReferences?.[0]?.uid, harness.podUid);
                  const encoded = staged?.data?.["material.json"];
                  assert.ok(encoded);
                  let deliveries: Array<{ sourceId: string; value: string }>;
                  try {
                    ({ deliveries } = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")));
                  } catch {
                    assert.fail("Invalid staged material (contents withheld)");
                  }
                  assert.equal(deliveries.length, 1);
                  assert.ok(
                    deliveries[0]?.sourceId === model.id,
                    "expected the selected model Source",
                  );
                  assert.ok(
                    deliveries[0]?.value === replacement,
                    "expected the replacement model credential",
                  );
                }
                const stop = held
                  ? `${path}/stop?expectedActiveRevisionId=${revision.id}`
                  : `${path}/stop`;
                await request("POST", stop, undefined, 202, box.app);
                if (held) {
                  // Only the saved UID identifies the Pod. Queued work alone cannot prove refusal.
                  type Attempt = { id: string; outcome: string; reason: string };
                  const first = await waitFor("first Stop attempt", async () => {
                    const { rows } = await pool.query<Attempt>(
                      `SELECT w.idempotency_key AS id, a.outcome, a.details->>'reasonCode' AS reason
                       FROM occ.controller_work w JOIN occ.audit_events a ON a.details->>'workId'=w.idempotency_key
                       WHERE w.namespace_id=$1 AND w.agent_id=$2 AND w.agent_target='stopped'
                       AND a.action='reconcile' AND a.details->>'attemptCount'='1'`,
                      [namespaceId, approved.id],
                    );
                    return rows[0];
                  });
                  assert.equal(first.outcome, "failure");
                  assert.equal(first.reason, "DEPENDENCY_UNAVAILABLE");
                  firstStopId = first.id;
                  assert.equal(held.listedUid(), harness.podUid);
                  assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
                  assert.ok(materialUid);
                  assert.equal(harness.getObject("Secret", material)?.metadata?.uid, materialUid);
                  // Stop was accepted, but the old Pod and its credential copy still exist.
                  assert.ok(replacement);
                  await assertUpdateRefused(replacement);
                  const error = await assertRefusedBoxDeploy(approved, box.app, model.id);
                  assert.equal(error.code, "RESOURCE_CONFLICT");
                  assert.equal(
                    error.message,
                    "Replacing an active staged managed-credential revision is not supported. Complete Stop before deploying again.",
                  );
                  const agent = await request("GET", path, undefined, 200, box.app);
                  assert.equal(agent.activeRevisionId, revision.id);
                  assert.equal(agent.desiredRuntimeState, "stopped");
                }
              } finally {
                held?.release();
              }
              const stopResult = await waitForStopWork(
                approved.id,
                "AMD64 Strands Box Agent to stop",
              );
              assert.equal(stopResult.state, "succeeded", stopResult.reason_code ?? "");
              if (firstStopId) {
                assert.equal(stopResult.id, firstStopId);
              }
              assert.equal(
                harness.hasObject("Deployment", `gateway-${digest(approved.id)}`),
                false,
              );
              assert.equal(
                harness.hasObject("ConfigMap", `${harness.harnessName}-listener`),
                false,
              );
              assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
              assert.equal(harness.hasObject("ConfigMap", harness.harnessName), false);
              assert.equal(harness.hasObject("ConfigMap", `${harness.harnessName}-release`), false);
              assert.equal(harness.hasObject("Secret", material), false);
            },
            5,
          );
          return { revision, harness };
        };

        const first = await deployAndStop();
        if (replacement) {
          // Once the old Pod and its material are gone, the same update can succeed.
          const updated = await updateModel(replacement);
          assert.equal(updated.statusCode, 200);
          assert.ok(updated.json().data.id === model.id, "expected the same model Source");
        }
        // Keep the saved Agent and the tenant objects left by Stop across revisions.
        const next = await deployAndStop(first.harness);
        assert.notEqual(next.revision.id, first.revision.id);
        assert.notEqual(next.harness.podUid, first.harness.podUid);
        assert.equal(next.harness.hasObject("Deployment", first.harness.harnessName), false);
      });
    }

    // Queue the real withdrawal behind the first scan. Hold its Source FK check until
    // the same Worker attempt waits for the Namespace held by that admission.
    const withdrawBehindRetirementScan = async ({
      pid,
      releaseScan,
      revision,
      sourceId,
      app,
      harness,
      workerName,
      workKey,
      whileBlocked,
    }: {
      pid: number;
      releaseScan: () => Promise<unknown>;
      revision: Readonly<AgentRevision>;
      sourceId: string;
      app: typeof nativeApp;
      harness: Awaited<ReturnType<typeof attachStagedBoxKubernetesHarness>>;
      workerName: string;
      workKey: string;
      whileBlocked?: () => Promise<void>;
    }) => {
      const queue = new PostgresWorkQueue(pool);
      const latePath = withdrawalPath(revision.agentId, sourceId);
      let blockedAttemptId: string | undefined;
      let submitted;
      let scanHeld = true;
      try {
        const scan = await waitForLockWaiter(pool, pid, "retirement recording withdrawal", {
          queryLike: "%UPDATE occ.credential_withdrawals SET last_reason%",
        });
        const scanning = await queue.findWork(workKey);
        assert.equal(scanning?.state, "claimed");
        assert.equal(scanning.leaseActive, true);
        assert.ok(scanning.auditAttemptId);
        assert.equal(harness.hasObject("Deployment", harness.harnessName), false);
        assert.equal(harness.hasObject("Secret", `${harness.harnessName}-material`), false);
        const sourceLock = await pool.connect();
        try {
          await sourceLock.query("BEGIN");
          const held = await sourceLock.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid FROM occ.credential_sources WHERE namespace_id=$1 AND id=$2 FOR UPDATE",
            [namespaceId, sourceId],
          );
          assert.equal(held.rowCount, 1);
          submitted = Promise.resolve(inject("POST", `${latePath}/withdraw`, undefined, app));
          const admission = await waitForLockWaiter(
            pool,
            scan,
            "late withdrawal waiting for the Namespace",
            { queryLike: "%FROM occ.namespaces%FOR UPDATE%" },
          );
          await releaseScan();
          scanHeld = false;
          const inserting = await waitForLockWaiter(
            pool,
            held.rows[0]!.pid,
            "admission checking the Source foreign key",
            { queryLike: "%INSERT INTO occ.credential_withdrawals%" },
          );
          assert.equal(inserting, admission);
          const settlement = await waitForLockWaiter(
            pool,
            admission,
            "settlement waiting for the Namespace held by admission",
            { queryLike: "%FROM occ.namespaces%FOR UPDATE%" },
          );
          const { rows } = await pool.query(
            "SELECT application_name FROM pg_stat_activity WHERE pid=$1",
            [settlement],
          );
          assert.equal(rows[0].application_name, workerName);
          // A new claim after a lost lease would already see the committed withdrawal.
          const blocked = await queue.findWork(workKey);
          assert.equal(blocked?.state, "claimed");
          assert.equal(blocked.leaseActive, true);
          assert.equal(blocked.auditAttemptId, scanning.auditAttemptId);
          blockedAttemptId = blocked.auditAttemptId;
          await whileBlocked?.();
        } finally {
          await sourceLock.query("ROLLBACK").finally(() => sourceLock.release(true));
        }
      } finally {
        try {
          if (scanHeld) {
            await releaseScan();
          }
        } finally {
          await Promise.allSettled([submitted]);
        }
      }
      assert.ok(submitted);
      const response = remember(await submitted);
      assert.equal(response.statusCode, 202, response.body);
      const admitted = response.json().data;
      assert.equal(admitted.revisionId, revision.id);
      assert.equal(admitted.credentialSourceId, sourceId);
      assert.equal(admitted.state, "pending");
      assert.equal(admitted.withdrawalInProgress, true);
      assert.ok(blockedAttemptId);
      return blockedAttemptId;
    };

    await t.test(
      "Strands Box direct static + rotating OAuth Sources enforce AC-3 admission, PATCH 409, renewal guards, chat continuity, and Stop retirement",
      async (subtest) => {
        const stripeTemplate = await request(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Box Stripe Direct API",
            mode: "static",
            destinations: [
              { host: "api.stripe.com", port: 443, path: "/v1/charges/**", method: "GET" },
              { host: "api.stripe.com", port: 443, path: "/v1/charges", method: "POST" },
            ],
          },
          201,
        );
        const stripeSource = await createStaticSource("Box Stripe Direct Static", {
          connectionTemplateId: stripeTemplate.id,
        });
        const overlapTemplate = await request(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Box OpenAI Overlap API",
            mode: "static",
            destinations: [{ host: "api.openai.com", port: 443, path: "/v1/**", method: "GET" }],
          },
          201,
        );
        const overlapSource = await createStaticSource("Box OpenAI Overlap Static", {
          connectionTemplateId: overlapTemplate.id,
        });

        // Verified manual OAuth Template + OAuth Source for rotating credsd:// direct delivery.
        const linearIssuer = "https://oauth.linear.example";
        const linearTokenUrl = `${linearIssuer}/oauth/token`;
        const linearTemplateId = `ctp_${randomUUID()}`;
        const linearOAuthClient = await request(
          "POST",
          "/credential-clients",
          {
            namespaceId,
            kind: "oauth2",
            displayName: "Box Linear OAuth Client",
            issuer: linearIssuer,
            allowedTokenUrls: [linearTokenUrl],
            clientId: `linear-client-${randomUUID()}`,
            tokenEndpointAuthMethod: "client_secret_post",
            clientSecret: randomUUID(),
          },
          201,
        );
        await state.transact(async (unit) => {
          await unit.connectionTemplates.createConnectionTemplate({
            id: linearTemplateId,
            namespaceId,
            displayName: "Box Linear Manual OAuth",
            createdAt: new Date().toISOString(),
            current: {
              templateId: linearTemplateId,
              version: 1,
              mode: "manual",
              issuer: linearIssuer,
              authorizationUrl: `${linearIssuer}/authorize`,
              tokenUrl: linearTokenUrl,
              scopes: ["read"],
              authorizationParameters: {},
              destinations: [
                { host: "api.linear.app", port: 443, path: "/graphql", methods: ["POST"] },
              ],
              configured: true,
              useSharedCallback: false,
              createdAt: new Date().toISOString(),
            },
          });
        });
        const linearSource = await owner.createSource(
          {
            type: "oauth2-refresh-token",
            namespaceId,
            name: "Box Linear Direct OAuth",
            connectionTemplateId: linearTemplateId,
            credentialClientId: linearOAuthClient.id,
            consent: {
              kind: "connection_template",
              version: 1,
              ownerPrincipalId: principal.id,
            },
            grant: {
              accessToken: `lin-initial-${randomUUID()}`,
              refreshToken: randomUUID(),
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              requestedScopes: ["read"],
              grantedScopes: ["read"],
            },
          },
          subtest.signal,
        );

        const directBoxAgent = await request(
          "POST",
          `${base}/agents`,
          {
            name: `Box Direct API Agent ${randomUUID()}`,
            configurationId: codexConfiguration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
              { sourceId: linearSource.id, environment: "LINEAR_TOKEN" },
            ],
          },
          201,
        );
        const directAgentPath = `${base}/agents/${directBoxAgent.id}`;

        // 1. Refused when only api.openai.com:443 is listed in policy.network.endpoints.
        const defaultEndpointBox = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            agentGrants: [
              {
                profile: "openai-responses",
                agentId: directBoxAgent.id,
                sourceId: nativeSource.id,
              },
            ],
          }),
        );
        const refusedDefaultEndpoints = await inject(
          "POST",
          `${directAgentPath}/deploy`,
          {},
          defaultEndpointBox.app,
        );
        assert.equal(refusedDefaultEndpoints.statusCode, 409, refusedDefaultEndpoints.body);

        // 2. Refused when an admitted direct endpoint host is missing from policy.network.endpoints.
        const missingEndpointBox = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            agentGrants: [
              {
                profile: "openai-responses",
                agentId: directBoxAgent.id,
                sourceId: nativeSource.id,
              },
            ],
            endpoints: [
              { host: "api.openai.com", ports: [443] },
              { host: "api.stripe.com", ports: [443] },
            ],
          }),
        );
        const refusedMissingEndpoint = await inject(
          "POST",
          `${directAgentPath}/deploy`,
          {},
          missingEndpointBox.app,
        );
        assert.equal(refusedMissingEndpoint.statusCode, 409, refusedMissingEndpoint.body);

        // 3. Refused when a direct binding overlaps the model destination prefix on api.openai.com.
        const fullEndpoints = [
          { host: "api.openai.com", ports: [443] },
          { host: "api.stripe.com", ports: [443] },
          { host: "api.linear.app", ports: [443] },
        ] as const;
        const box = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            providerHarness: "pod-spec",
            agentGrants: [
              {
                profile: "openai-responses",
                agentId: directBoxAgent.id,
                sourceId: nativeSource.id,
              },
            ],
            endpoints: fullEndpoints,
          }),
          admissionClients,
          fixtureOAuthIssuer(
            {
              issuer: linearIssuer,
              authorizationUrl: `${linearIssuer}/authorize`,
              tokenUrl: linearTokenUrl,
            },
            ["client_secret_post"],
            async () =>
              Response.json({
                access_token: `lin-rotated-${randomUUID()}`,
                refresh_token: randomUUID(),
                token_type: "Bearer",
                expires_in: 3600,
                scope: "read",
              }),
          ),
        );
        const boxProxy = box.controller.selectedDriver("credential_proxy");
        assert.ok(boxProxy instanceof StrandsBoxCredentialProxyDriver);
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: overlapSource.id, environment: "OVERLAP_API_KEY" },
            ],
          },
          200,
          box.app,
        );
        const refusedOverlap = await inject("POST", `${directAgentPath}/deploy`, {}, box.app);
        assert.equal(refusedOverlap.statusCode, 409, refusedOverlap.body);

        // Restore valid static + rotating OAuth direct Sources and deploy end-to-end!
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
              { sourceId: linearSource.id, environment: "LINEAR_TOKEN" },
            ],
          },
          200,
          box.app,
        );
        // Deploy the direct Agent's next revision and attach its Box fixture.
        const deployDirectBox = async () => {
          const deployed = await request("POST", `${directAgentPath}/deploy`, {}, 202, box.app);
          const revision = await box.controller.transact((unit) =>
            unit.revisions.findRevision(namespaceId, directBoxAgent.id, deployed.id),
          );
          assert.ok(revision);
          const harness = await attachStagedBoxKubernetesHarness(subtest, {
            box: box.drivers,
            namespaceId,
            kubernetesNamespace,
            namespaceObject,
            placedNamespace,
            agentId: directBoxAgent.id,
            revision,
            core,
          });
          return { revision, harness };
        };
        // A pending withdrawal keeps a first activation without Repository access waiting, so the
        // deployment ends at its convergence deadline. It must name the withdrawal and retire the
        // published Box in the same commit instead of leaving the Pod for a Stop.
        {
          const { revision: held, harness: target } = await deployDirectBox();
          assert.equal(held.repositoryCredentials, undefined);
          const compute = box.drivers.computeDriver as KubernetesComputeDriver;
          const queue = new PostgresWorkQueue(pool);
          const reconcileKey = `agent_revision:${held.id}:reconcile`;
          const waiting = subtest.mock.method(compute, "activateRevision", async () => {
            throw new ActivationPendingError(
              "CREDENTIAL_ACTIVATION_PENDING",
              "Awaiting the Box execution.",
            );
          });
          try {
            await withWorker(
              box.drivers,
              () =>
                waitUntil(
                  "the published activation to wait for the Box execution",
                  async () =>
                    (await queue.findWorkAttempt(reconcileKey, "CREDENTIAL_ACTIVATION_PENDING")) !==
                      undefined &&
                    (await request("GET", directAgentPath, undefined, 200, box.app))
                      .activeRevisionId === held.id,
                ),
              5,
            );
          } finally {
            waiting.mock.restore();
          }
          await request(
            "POST",
            `${withdrawalPath(directBoxAgent.id, stripeSource.id)}/withdraw`,
            undefined,
            202,
            box.app,
          );
          await pool.query(
            "UPDATE occ.controller_work SET available_at=clock_timestamp() WHERE idempotency_key=$1 AND state='queued'",
            [reconcileKey],
          );
          // This Worker's deadline has already passed for the waiting deployment.
          await withWorker(
            box.drivers,
            async () => {
              const failed = await waitFor("the withdrawn activation to end", async () => {
                const work = await queue.findWork(reconcileKey);
                return work?.state === "failed_permanent" || work?.state === "succeeded"
                  ? work
                  : undefined;
              });
              assert.equal(failed.state, "failed_permanent");
              assert.equal(failed.reasonCode, "CREDENTIAL_WITHDRAWN");
              await waitUntil(
                "the withdrawal-stopped Box to retire",
                async () =>
                  (await queue.findWork(repositoryRetirementWorkKey(held.id)))?.state ===
                  "succeeded",
              );
            },
            5,
            undefined,
            1,
          );
          const agent = await request("GET", directAgentPath, undefined, 200, box.app);
          assert.equal(agent.activeRevisionId ?? undefined, undefined);
          assert.equal(target.hasPod(), false);
          const withdrawal = await state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(namespaceId, held.id, stripeSource.id),
          );
          assert.equal(withdrawal?.state, "revoked");
          assert.equal(withdrawal.lastReason, "WITHDRAWAL_REVISION_RETIRED");
        }
        // Rotate after publication but before the first activation checks its held seed.
        // The real Compute status failure must register retirement in the same commit as failure.
        {
          const { revision: held, harness: target } = await deployDirectBox();
          assert.equal(held.repositoryCredentials, undefined);
          const compute = box.drivers.computeDriver as KubernetesComputeDriver;
          const activate = compute.activateRevision.bind(compute);
          const queue = new PostgresWorkQueue(pool);
          const reconcileKey = `agent_revision:${held.id}:reconcile`;
          const retirementKey = repositoryRetirementWorkKey(held.id);
          const present = (suffix: string) =>
            target.hasObject("Secret", target.harnessName + suffix);
          let rotated = false;
          let rotationError: unknown;
          const hook = subtest.mock.method(
            compute,
            "activateRevision",
            async (...args: Parameters<typeof activate>) => {
              if (args[0].id === held.id && !rotated) {
                try {
                  const agent = await request("GET", directAgentPath, undefined, 200, box.app);
                  assert.equal(agent.activeRevisionId, held.id);
                  assert.equal(target.hasPod(), true);
                  assert.equal(target.releaseCreates(), 0);
                  assert.equal(present("-material"), true);
                  await request(
                    "POST",
                    `${base}/credential-sources/${linearSource.id}/rotate`,
                    undefined,
                    200,
                    box.app,
                  );
                  assert.equal(present("-refresh"), true);
                  rotated = true;
                } catch (error) {
                  rotationError = error;
                  throw error;
                }
              }
              return activate(...args);
            },
          );
          try {
            await withWorker(
              box.drivers,
              async () => {
                const failed = await waitFor(
                  "terminal first activation after OAuth rotation",
                  async () => {
                    if (rotationError) {
                      throw rotationError;
                    }
                    const work = await queue.findWork(reconcileKey);
                    return work?.state === "failed_permanent" || work?.state === "succeeded"
                      ? work
                      : undefined;
                  },
                );
                assert.equal(rotated, true);
                assert.equal(target.releaseCreates(), 0);
                assert.equal(failed.state, "failed_permanent");
                assert.equal(failed.reasonCode, "CREDENTIAL_SOURCE_VERSION_CHANGED");
                const retirement = await queue.findWork(retirementKey);
                if (!retirement) {
                  const agent = await request("GET", directAgentPath, undefined, 200, box.app);
                  assert.fail(
                    `Missing ${retirementKey} after terminal activation failure: active=${agent.activeRevisionId === held.id}, pod=${target.hasPod()}, material=${present("-material")}, refresh=${present("-refresh")}`,
                  );
                }
                await waitUntil(
                  "published Box with a failed seed to retire",
                  async () => (await queue.findWork(retirementKey))?.state === "succeeded",
                );
                const agent = await request("GET", directAgentPath, undefined, 200, box.app);
                assert.equal(agent.activeRevisionId ?? undefined, undefined);
                assert.equal(target.hasPod(), false);
                assert.equal(target.hasObject("Deployment", target.harnessName), false);
                assert.equal(present("-material"), false);
                assert.equal(present("-refresh"), false);
              },
              5,
            );
          } finally {
            hook.mock.restore();
          }
        }

        const deployed = await request("POST", `${directAgentPath}/deploy`, {}, 202, box.app);
        const revision = await box.controller.transact((unit) =>
          unit.revisions.findRevision(namespaceId, directBoxAgent.id, deployed.id),
        );
        assert.ok(revision);
        assert.deepEqual(
          revision.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind),
          ["model", "credential_source", "credential_source"],
        );

        const harness = await attachStagedBoxKubernetesHarness(subtest, {
          box: box.drivers,
          namespaceId,
          kubernetesNamespace,
          namespaceObject,
          placedNamespace,
          agentId: directBoxAgent.id,
          revision,
          core,
        });

        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(
              directBoxAgent.id,
              revision.id,
              "Strands Box direct API Agent to activate",
            );
            assert.equal(
              (await request("GET", directAgentPath, undefined, 200, box.app)).activeRevisionId,
              revision.id,
            );
            const config = harness.getObject<V1ConfigMap>("ConfigMap", harness.harnessName);
            const boxToml = config?.data?.["box.toml"] ?? "";
            const policyDw = config?.data?.["policy.dw"] ?? "";
            assert.ok(boxToml.includes("[experimental-features]\nsecret-sources = true\n"));
            assert.ok(boxToml.includes("[egress.api_0]"));
            assert.ok(boxToml.includes('secret.ref = "credsd://api_0"'));
            assert.ok(boxToml.includes('secret.type = "token"'));
            assert.ok(boxToml.includes('secret.env = "STRIPE_API_KEY"'));
            assert.ok(boxToml.includes("[egress.api_1]"));
            assert.ok(boxToml.includes('secret.ref = "credsd://api_1"'));
            assert.ok(boxToml.includes('secret.env = "LINEAR_TOKEN"'));
            assert.ok(boxToml.includes('"/usr/bin/curl"'));
            assert.ok(policyDw.includes('context.input.program_path == "/usr/bin/curl"'));
          },
          5,
        );

        // 4. Static direct Source PATCH returns 409 while active (even after removing from draft!).
        const patchWhileActive = await inject(
          "PATCH",
          `${base}/credential-sources/${stripeSource.id}`,
          { secret: `sk-stripe-rotated-${randomUUID()}` },
          box.app,
        );
        assert.equal(patchWhileActive.statusCode, 409, patchWhileActive.body);
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [{ sourceId: nativeSource.id }],
          },
          200,
          box.app,
        );
        const patchAfterDraftEdit = await inject(
          "PATCH",
          `${base}/credential-sources/${stripeSource.id}`,
          { secret: `sk-stripe-rotated-${randomUUID()}` },
          box.app,
        );
        assert.equal(patchAfterDraftEdit.statusCode, 409, patchAfterDraftEdit.body);

        // 5. Re-bind the live API process's renewalAuthorizer onto the shared Proxy driver
        // after the ephemeral Worker stopped and closed its own pool, then exercise real
        // Native IAM grant changes through StrandsBoxCredentialProxyDriver.notifyCredentialUpdated
        // with the Worker offline — while non-model withdrawal keeps POST /chat UNBLOCKED!
        await installTokenServiceDriver(
          selectedController(box.drivers),
          withCustody(box.drivers),
          state,
        );
        const linearRef = {
          kind: "credential_source" as const,
          namespaceId,
          id: linearSource.id,
        };
        const stripeRef = {
          kind: "credential_source" as const,
          namespaceId,
          id: stripeSource.id,
        };
        const readRefreshSecret = () => {
          const secret = harness.getObject<V1Secret>("Secret", `${harness.harnessName}-refresh`);
          const encoded = secret?.data?.["tokens.json"];
          if (!secret || !encoded) {
            return undefined;
          }
          const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as {
            tokens: Record<string, { version: string; value: string; expiresAt: string }>;
          };
          return {
            resourceVersion: secret.metadata?.resourceVersion,
            tokens: payload.tokens,
          };
        };
        const pushLinearRenewal = async (version: string) => {
          const credential = randomUUID();
          material.push(credential);
          const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
          let resolveCalls = 0;
          await boxProxy.notifyCredentialUpdated(
            { sourceRef: linearRef, version },
            async () => {
              resolveCalls += 1;
              return { version, credential, expiresAt };
            },
            subtest.signal,
          );
          assert.equal(resolveCalls, 1);
          return { version, value: credential, expiresAt };
        };
        const expectRefusedLinearRenewal = async (version: string) => {
          let resolveCalls = 0;
          await assert.rejects(
            boxProxy.notifyCredentialUpdated(
              { sourceRef: linearRef, version },
              async () => {
                resolveCalls += 1;
                return {
                  version,
                  credential: `lin-refused-${version}-${randomUUID()}`,
                  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                };
              },
              subtest.signal,
            ),
            {
              name: "CredentialWithdrawalRefusedError",
              code: "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
            },
          );
          assert.equal(resolveCalls, 0);
        };

        const v1 = await pushLinearRenewal("v1");
        assert.deepEqual(readRefreshSecret()?.tokens[linearSource.id], v1);
        const versionAfterV1 = readRefreshSecret()?.resourceVersion;
        assert.ok(versionAfterV1);

        // Locate the actual Native IAM operate bindings for this deployed Agent's ServicePrincipal.
        const initialBindings = await state.read((view) =>
          view.iamPolicy.listAccessBindings(namespaceId),
        );
        const stripeOperateBinding = initialBindings.find(
          (binding) =>
            binding.subjectKind === "identity" &&
            binding.subjectId === revision.servicePrincipalId &&
            binding.resourceKind === "credential_source" &&
            binding.resourceId === stripeSource.id,
        );
        const linearOperateBinding = initialBindings.find(
          (binding) =>
            binding.subjectKind === "identity" &&
            binding.subjectId === revision.servicePrincipalId &&
            binding.resourceKind === "credential_source" &&
            binding.resourceId === linearSource.id,
        );
        assert.ok(stripeOperateBinding, "expected Native IAM binding on static direct Source");
        assert.ok(linearOperateBinding, "expected Native IAM binding on rotating direct Source");

        // (a) Revoking real Native IAM credential_source:operate on the unrelated static Source
        // leaves the rotating Source's renewal allowed and advances the refresh Secret version.
        await request(
          "DELETE",
          `${base}/iam/access-bindings/${stripeOperateBinding.id}`,
          undefined,
          204,
          box.app,
        );
        assert.equal(
          (
            await box.controller.selectedDriver("iam").authorize({
              principalId: revision.servicePrincipalId,
              action: "operate",
              resource: stripeRef,
            })
          ).allowed,
          false,
        );
        const v2 = await pushLinearRenewal("v2");
        const refreshAfterUnrelatedDenial = readRefreshSecret();
        assert.deepEqual(refreshAfterUnrelatedDenial?.tokens[linearSource.id], v2);
        assert.notEqual(refreshAfterUnrelatedDenial?.resourceVersion, versionAfterV1);

        // (b) Revoking real Native IAM credential_source:operate on the pushed rotating Source
        // refuses renewal through notifyCredentialUpdated and leaves the refresh Secret unchanged.
        await request(
          "DELETE",
          `${base}/iam/access-bindings/${linearOperateBinding.id}`,
          undefined,
          204,
          box.app,
        );
        assert.equal(
          (
            await box.controller.selectedDriver("iam").authorize({
              principalId: revision.servicePrincipalId,
              action: "operate",
              resource: linearRef,
            })
          ).allowed,
          false,
        );
        await expectRefusedLinearRenewal("v3");
        assert.deepEqual(readRefreshSecret(), refreshAfterUnrelatedDenial);

        // Restoring the Native IAM grant on the pushed Source allows renewal to advance again.
        await request(
          "POST",
          `${base}/iam/access-bindings`,
          {
            subjectKind: "identity",
            subjectId: revision.servicePrincipalId,
            roleId: linearOperateBinding.roleId,
            resourceKind: "credential_source",
            resourceId: linearSource.id,
          },
          201,
          box.app,
        );
        const v3 = await pushLinearRenewal("v3");
        const refreshAfterRestore = readRefreshSecret();
        assert.deepEqual(refreshAfterRestore?.tokens[linearSource.id], v3);
        assert.notEqual(
          refreshAfterRestore?.resourceVersion,
          refreshAfterUnrelatedDenial?.resourceVersion,
        );

        // Withdraw the non-model direct OAuth Source with Worker offline:
        // - records pending withdrawal
        // - immediately blocks direct OAuth renewal through notifyCredentialUpdated
        // - keeps POST /chat (resolveAgentChat) UNBLOCKED because model Source is not withdrawn!
        await request(
          "POST",
          `${base}/agents/${directBoxAgent.id}/credential-sources/${linearSource.id}/withdraw`,
          undefined,
          202,
          box.app,
        );
        await expectRefusedLinearRenewal("v4");
        assert.deepEqual(readRefreshSecret(), refreshAfterRestore);
        assert.equal(
          (await box.controller.resolveAgentChat(principal.id, directBoxAgent.id, namespaceId))
            .revision?.id,
          revision.id,
          "Withdrawing a non-model direct Source must keep POST /chat unblocked",
        );

        // Restore the unrelated static Source's operate grant removed in 5(a) so active
        // maintenance below exercises the pending linearSource withdrawal rather than an IAM denial.
        await request(
          "POST",
          `${base}/iam/access-bindings`,
          {
            subjectKind: "identity",
            subjectId: revision.servicePrincipalId,
            roleId: stripeOperateBinding.roleId,
            resourceKind: "credential_source",
            resourceId: stripeSource.id,
          },
          201,
          box.app,
        );

        // 5b. While the withdrawal waits for Stop, active maintenance only reads the retained
        // deployment's status. A still-valid OAuth token or an unavailable read keeps the pending
        // withdrawal's outcome; an expired OAuth token fails the revision as the unblocked pass does.
        const maintenanceQueue = new PostgresWorkQueue(pool);
        const boxCompute = box.drivers.computeDriver as KubernetesComputeDriver;
        // The real read still answers while the withdrawal blocks every push.
        assert.deepEqual(
          await withWorker(box.drivers, () =>
            boxCompute.observeCredentialDeployment(revision, subtest.signal),
          ),
          { state: "ready" },
        );
        // Numbered maintenance keys, as the Worker chains them, spaced so that a continued
        // bucket never collides with the next case.
        let maintenanceBucket = 1000;
        const maintainBehindWithdrawal = async (
          name: string,
          observe: KubernetesComputeDriver["observeCredentialDeployment"] | undefined,
          settledCode: string | undefined,
          maintained: Readonly<AgentRevision> = revision,
          reads = true,
          runWorker = withWorker,
        ) => {
          maintenanceBucket += 10;
          const key = `agent_revision:${maintained.id}:maintenance:${maintenanceBucket}`;
          await maintenanceQueue.enqueue({
            idempotencyKey: key,
            namespaceId,
            agentId: directBoxAgent.id,
            revisionId: maintained.id,
            actorId: principal.id,
          });
          // Without a stub the real status read runs and is only counted.
          const observed = observe
            ? subtest.mock.method(boxCompute, "observeCredentialDeployment", observe)
            : subtest.mock.method(boxCompute, "observeCredentialDeployment");
          const prepare = subtest.mock.method(boxCompute, "prepareRevision");
          try {
            const attempt = await runWorker(box.drivers, () =>
              waitFor(`maintenance ${name} behind the pending withdrawal`, async () =>
                !reads || observed.mock.callCount() > 0
                  ? maintenanceQueue.findWorkAttempt(key, settledCode)
                  : undefined,
              ),
            );
            if (settledCode !== undefined) {
              assert.equal(attempt.code, settledCode);
            }
            assert.equal(observed.mock.callCount() > 0, reads, `${name}: status read`);
            assert.ok(
              observed.mock.calls.every(({ arguments: [read] }) => read.id === maintained.id),
            );
            assert.equal(
              prepare.mock.calls.filter(({ arguments: [read] }) => read.id === maintained.id)
                .length,
              0,
              "a pending withdrawal must keep maintenance from preparing or delivering",
            );
            return {
              work: await maintenanceQueue.findWork(key),
              // Only the real read's answers; a stub that throws leaves a rejected result.
              statuses: observe
                ? []
                : await Promise.all(observed.mock.calls.map(({ result }) => result)),
            };
          } finally {
            observed.mock.restore();
            prepare.mock.restore();
            // A deferred pass would otherwise be claimed again by the next Worker.
            await pool.query(
              "UPDATE occ.controller_work SET state='succeeded', completed_at=clock_timestamp(), reason_code=$2 WHERE idempotency_key=$1 AND state NOT IN ('succeeded','failed_permanent')",
              [key, settledCode],
            );
          }
        };
        // The terminal-runtime cleanup that a failed revision registers stops its Pod and clears
        // the active pointer.
        const waitForFailedRevisionRetired = async (
          retired: Readonly<AgentRevision>,
          retiredHarness: typeof harness,
          settled: () => Promise<boolean> = async () => true,
          runWorker = withWorker,
        ) => {
          await runWorker(
            box.drivers,
            () =>
              waitUntil(`the failed Box revision ${retired.id} to retire`, async () => {
                const agent = await request("GET", directAgentPath, undefined, 200, box.app);
                return (
                  (agent.activeRevisionId ?? undefined) === undefined &&
                  !retiredHarness.hasObject("Deployment", retiredHarness.harnessName) &&
                  (await settled())
                );
              }),
            5,
          );
          assert.equal(
            (await maintenanceQueue.findWork(repositoryRetirementWorkKey(retired.id)))?.state,
            "succeeded",
          );
        };
        // A Driver that ignores cancellation: its status stays unresolved until the test releases
        // it, so only a Worker that stops waiting at the 5-second limit can record an outcome.
        let releaseLateStatus = () => {};
        let lateStatusReleased = false;
        const lateStatus = new Promise<{ state: "failed"; code: string }>((resolve) => {
          releaseLateStatus = () => {
            lateStatusReleased = true;
            resolve({ state: "failed", code: "CREDENTIAL_SOURCE_VERSION_CHANGED" });
          };
        });
        subtest.after(releaseLateStatus);
        for (const [name, observe] of [
          ["valid-token", async () => ({ state: "pending" as const })],
          [
            "status-unavailable",
            async () => {
              throw new Error("status unavailable");
            },
          ],
          ["deadline-timeout-discards-late-failure", () => lateStatus],
        ] as const) {
          const { work } = await maintainBehindWithdrawal(
            name,
            observe,
            "CREDENTIAL_WITHDRAWAL_PENDING",
          );
          // A numbered maintenance bucket records a pending pass as failed and continues the chain.
          assert.equal(work?.reasonCode, "CREDENTIAL_WITHDRAWAL_PENDING", name);
          if (name === "deadline-timeout-discards-late-failure") {
            assert.equal(lateStatusReleased, false, "the Worker settled while the Driver waited");
            // The late failed status must leave the revision active (checked below).
            releaseLateStatus();
            await lateStatus;
          }
          assert.equal(
            (await request("GET", directAgentPath, undefined, 200, box.app)).activeRevisionId,
            revision.id,
            `${name}: the revision must stay active`,
          );
        }
        // Either the maintenance Worker or the next Worker can claim retirement. Give every
        // connection in both pools the same non-default isolation and identify the actual waiter.
        const retirementWorkerName = `retirement-${randomUUID()}`;
        const withRepeatableReadWorker = async <T>(
          drivers: typeof runtime,
          run: () => Promise<T>,
          maxAttempts = 1,
        ) => {
          const workerPool = new pg.Pool({
            connectionString: databaseUrl,
            application_name: retirementWorkerName,
            options: "-c default_transaction_isolation=repeatable\\ read",
          });
          return withWorker(
            drivers,
            async () => {
              const { rows } = await workerPool.query("SHOW default_transaction_isolation");
              assert.equal(rows[0].default_transaction_isolation, "repeatable read");
              return run();
            },
            maxAttempts,
            workerPool,
          );
        };
        const retire = async () => {
          const { work: expired } = await maintainBehindWithdrawal(
            "expired-token",
            async () => ({ state: "failed" as const, code: "CREDENTIAL_SOURCE_VERSION_CHANGED" }),
            "CREDENTIAL_SOURCE_VERSION_CHANGED",
            revision,
            true,
            withRepeatableReadWorker,
          );
          assert.equal(expired?.state, "failed_permanent");
          // The unblocked pass maps the same error to the same permanent result (repairActiveRevision).
          assert.equal(expired.reasonCode, "CREDENTIAL_SOURCE_VERSION_CHANGED");
          // 6. Without Repository access, too, the failed revision is retired without a Stop: its Pod
          // goes, the pending withdrawal closes as retired, the active pointer is cleared, and the
          // static Source can be edited again.
          const retiredWithdrawal = () =>
            state.read((view) =>
              view.credentialSources.findCredentialWithdrawal(
                namespaceId,
                revision.id,
                linearSource.id,
              ),
            );
          await waitForFailedRevisionRetired(
            revision,
            harness,
            async () => {
              const withdrawal = await retiredWithdrawal();
              return withdrawal?.state === "revoked";
            },
            withRepeatableReadWorker,
          );
          assert.equal((await retiredWithdrawal())?.lastReason, "WITHDRAWAL_REVISION_RETIRED");
          assert.equal(harness.hasObject("Secret", `${harness.harnessName}-material`), false);
          assert.equal(harness.hasObject("Secret", `${harness.harnessName}-refresh`), false);
        };

        // Queue the real withdrawal behind the retirement scan, ahead of the pointer clear.
        // Hold its Source FK check until the settlement is waiting on admission. That puts
        // the pending row's commit after settlement takes its first snapshot.
        const retirementKey = repositoryRetirementWorkKey(revision.id);
        let blockedAttemptId: string | undefined;
        const blocker = await pool.connect();
        try {
          await blocker.query("BEGIN");
          const held = await blocker.query<{ pid: number }>(
            `SELECT pg_backend_pid() AS pid FROM occ.credential_withdrawals
             WHERE namespace_id=$1 AND revision_id=$2 AND credential_source_id=$3
               AND state='pending' FOR UPDATE`,
            [namespaceId, revision.id, linearSource.id],
          );
          assert.equal(held.rowCount, 1);
          const results = await Promise.allSettled([
            withdrawBehindRetirementScan({
              pid: held.rows[0]!.pid,
              releaseScan: () => blocker.query("ROLLBACK"),
              revision,
              sourceId: stripeSource.id,
              app: box.app,
              harness,
              workerName: retirementWorkerName,
              workKey: retirementKey,
            }).then((attemptId) => {
              blockedAttemptId = attemptId;
            }),
            retire(),
          ]);
          for (const result of results) {
            if (result.status === "rejected") {
              throw result.reason;
            }
          }
        } finally {
          blocker.release(true);
        }

        const completed = await maintenanceQueue.findWork(retirementKey);
        assert.equal(completed?.state, "succeeded");
        assert.ok(blockedAttemptId);
        assert.equal(completed.auditAttemptId, blockedAttemptId);

        const readLate = () =>
          state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(
              namespaceId,
              revision.id,
              stripeSource.id,
            ),
          );
        assert.equal(
          (await readLate())?.state,
          "revoked",
          "the blocked retirement claim must settle the withdrawal before clearing the pointer",
        );

        // Drain the late work, then check its final state and audit.
        await withWorker(box.drivers, () =>
          waitUntil("no outstanding withdrawal for the retired revision", () =>
            state.read(async (view) => {
              return !(await view.operations.hasOutstandingCredentialWithdrawalWork(
                namespaceId,
                revision.id,
              ));
            }),
          ),
        );
        const late = await readLate();
        assert.ok(late);
        const latest = await pool.query<StopWork>(
          `SELECT idempotency_key AS id, state, reason_code FROM occ.controller_work
           WHERE namespace_id=$1 AND agent_id=$2 AND revision_id=$3
             AND agent_target='credentials_withdrawn' ORDER BY created_at DESC LIMIT 1`,
          [namespaceId, directBoxAgent.id, revision.id],
        );
        const audit = await pool.query<{ outcome: string; reason: string }>(
          `SELECT outcome, details->>'reasonCode' AS reason FROM occ.audit_events
           WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw'
             AND details->>'revisionId'=$3 AND details->'credentialSourceIds' ? $4`,
          [namespaceId, directBoxAgent.id, revision.id, stripeSource.id],
        );
        assert.deepEqual(
          {
            state: late.state,
            reason: late.lastReason,
            completed: late.completedAt !== undefined,
            work: latest.rows[0]?.state,
            workReason: latest.rows[0]?.reason_code,
            audit: audit.rows,
          },
          {
            state: "revoked",
            reason: "WITHDRAWAL_REVISION_RETIRED",
            completed: true,
            work: "succeeded",
            workReason: "RECONCILE_SUCCEEDED",
            audit: [{ outcome: "success", reason: "WITHDRAWAL_REVISION_RETIRED" }],
          },
          "confirmed retirement must close a withdrawal admitted after the first scan",
        );
        const patchAfterRetirement = await inject(
          "PATCH",
          `${base}/credential-sources/${stripeSource.id}`,
          { secret: `sk-stripe-rotated-after-retirement-${randomUUID()}` },
          box.app,
        );
        assert.equal(patchAfterRetirement.statusCode, 200, patchAfterRetirement.body);

        // 6b. The unblocked pass, no withdrawal involved: a retained Box credential that failed
        // (as Compute reports an expired OAuth token) retires the revision the same way, and the
        // Agent deploys again without a Stop.
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
            ],
          },
          200,
          box.app,
        );
        const { revision: unblockedRevision, harness: unblockedHarness } = await deployDirectBox();
        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(
              directBoxAgent.id,
              unblockedRevision.id,
              "Strands Box unblocked Agent to activate",
            );
          },
          5,
        );
        maintenanceBucket += 10;
        const unblockedKey = `agent_revision:${unblockedRevision.id}:maintenance:${maintenanceBucket}`;
        await maintenanceQueue.enqueue({
          idempotencyKey: unblockedKey,
          namespaceId,
          agentId: directBoxAgent.id,
          revisionId: unblockedRevision.id,
          actorId: principal.id,
        });
        const failedPreparation = subtest.mock.method(boxCompute, "prepareRevision", async () => {
          throw new CredentialDeploymentFailedError("CREDENTIAL_SOURCE_VERSION_CHANGED");
        });
        try {
          await withWorker(box.drivers, () =>
            waitFor("the unblocked maintenance pass to fail", () =>
              maintenanceQueue.findWorkAttempt(unblockedKey, "CREDENTIAL_SOURCE_VERSION_CHANGED"),
            ),
          );
        } finally {
          failedPreparation.mock.restore();
        }
        assert.equal((await maintenanceQueue.findWork(unblockedKey))?.state, "failed_permanent");
        await waitForFailedRevisionRetired(unblockedRevision, unblockedHarness);

        // 7. A static-only revision behind a pending withdrawal: the real status read answers
        // without an expiry, and the pass keeps the pending withdrawal's outcome.
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: stripeSource.id, environment: "STRIPE_API_KEY" },
            ],
          },
          200,
          box.app,
        );
        const { revision: staticRevision, harness: staticHarness } = await deployDirectBox();
        assert.deepEqual(
          staticRevision.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind),
          ["model", "credential_source"],
        );
        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(
              directBoxAgent.id,
              staticRevision.id,
              "Strands Box static-only Agent to activate",
            );
          },
          5,
        );
        await request(
          "POST",
          `${base}/agents/${directBoxAgent.id}/credential-sources/${stripeSource.id}/withdraw`,
          undefined,
          202,
          box.app,
        );
        const staticOnly = await maintainBehindWithdrawal(
          "static-only",
          undefined,
          "CREDENTIAL_WITHDRAWAL_PENDING",
          staticRevision,
        );
        assert.ok(
          staticOnly.statuses.every((status) => status !== undefined && status.state !== "failed"),
        );
        assert.equal(staticOnly.work?.reasonCode, "CREDENTIAL_WITHDRAWAL_PENDING");
        assert.equal(
          (await request("GET", directAgentPath, undefined, 200, box.app)).activeRevisionId,
          staticRevision.id,
          "a static-only revision must stay active behind its pending withdrawal",
        );
        await withWorker(
          box.drivers,
          async () => {
            await request("POST", `${directAgentPath}/stop`, undefined, 202, box.app);
            const stopped = await waitForStopWork(
              directBoxAgent.id,
              "Strands Box static-only Agent to stop",
            );
            assert.equal(stopped.state, "succeeded", stopped.reason_code ?? "");
          },
          5,
        );
        assert.equal(staticHarness.hasObject("Deployment", staticHarness.harnessName), false);

        // 8. A revision whose only staged Source is the model never reads the status, even one
        // that would report an expiry: its withdrawal keeps its own path.
        await request(
          "PATCH",
          directAgentPath,
          {
            configurationId: codexConfiguration.id,
            credentialSources: [{ sourceId: nativeSource.id }],
          },
          200,
          box.app,
        );
        const { revision: modelRevision, harness: modelHarness } = await deployDirectBox();
        assert.deepEqual(
          modelRevision.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind),
          ["model"],
        );
        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(
              directBoxAgent.id,
              modelRevision.id,
              "Strands Box model-only Agent to activate",
            );
          },
          5,
        );
        await request(
          "POST",
          `${base}/agents/${directBoxAgent.id}/credential-sources/${nativeSource.id}/withdraw`,
          undefined,
          202,
          box.app,
        );
        const modelOnly = await maintainBehindWithdrawal(
          "model-only",
          async () => ({ state: "failed" as const, code: "CREDENTIAL_SOURCE_VERSION_CHANGED" }),
          undefined,
          modelRevision,
          false,
        );
        assert.notEqual(modelOnly.work?.reasonCode, "CREDENTIAL_SOURCE_VERSION_CHANGED");
        await withWorker(
          box.drivers,
          async () => {
            await request("POST", `${directAgentPath}/stop`, undefined, 202, box.app);
            const stopped = await waitForStopWork(
              directBoxAgent.id,
              "Strands Box model-only Agent to stop",
            );
            assert.equal(stopped.state, "succeeded", stopped.reason_code ?? "");
          },
          5,
        );
        assert.equal(modelHarness.hasObject("Deployment", modelHarness.harnessName), false);
      },
    );

    await t.test(
      "explicit Stop settles a withdrawal admitted after the first Box scan",
      async (subtest) => {
        // A single revision leaves no predecessor teardown between this scan and Stop's finalizer.
        const model = await createStaticSource("Stop model", {
          config: { provider_preset: "openai" },
        });
        const template = await request(
          "POST",
          "/connection-templates",
          {
            namespaceId,
            displayName: "Stop direct source",
            mode: "static",
            destinations: [
              { host: "api.stripe.com", port: 443, path: "/v1/charges", method: "POST" },
            ],
          },
          201,
        );
        const direct = await createStaticSource("Stop direct", {
          connectionTemplateId: template.id,
        });
        const agent = await request(
          "POST",
          `${base}/agents`,
          {
            name: `Box explicit Stop ${randomUUID()}`,
            configurationId: codexConfiguration.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: model.id },
            credentialSources: [
              { sourceId: model.id },
              { sourceId: direct.id, environment: "STRIPE_API_KEY" },
            ],
          },
          201,
        );
        const path = `${base}/agents/${agent.id}`;
        const box = await mountStockBox(
          subtest,
          stockBoxInstallation({
            arch: "amd64",
            providerHarness: "pod-spec",
            agentGrants: [{ profile: "openai-responses", agentId: agent.id, sourceId: model.id }],
            endpoints: [
              { host: "api.openai.com", ports: [443] },
              { host: "api.stripe.com", ports: [443] },
            ],
          }),
        );
        const deployed = await request("POST", `${path}/deploy`, {}, 202, box.app);
        const revision = await box.controller.transact((unit) =>
          unit.revisions.findRevision(namespaceId, agent.id, deployed.id),
        );
        assert.ok(revision);
        assert.equal(revision.egressPlan, undefined);
        const harness = await attachStagedBoxKubernetesHarness(subtest, {
          box: box.drivers,
          namespaceId,
          kubernetesNamespace,
          namespaceObject,
          placedNamespace,
          agentId: agent.id,
          revision,
          core,
        });
        const read = (id: string) =>
          state.read((view) =>
            view.credentialSources.findCredentialWithdrawal(namespaceId, revision.id, id),
          );
        const drained = () =>
          state.read(
            async (view) =>
              !(await view.operations.hasOutstandingCredentialWithdrawalWork(
                namespaceId,
                revision.id,
              )),
          );
        const queue = new PostgresWorkQueue(pool);
        await withWorker(
          box.drivers,
          async () => {
            await waitForReconcileWork(agent.id, revision.id, "explicit Stop fixture to activate");
          },
          5,
        );
        await withWorker(box.drivers, async () => {
          await request(
            "POST",
            `${withdrawalPath(agent.id, direct.id)}/withdraw`,
            undefined,
            202,
            box.app,
          );
          await waitUntil("the first withdrawal to settle pending", drained);
          assert.equal(
            (await read(direct.id))?.lastReason,
            "CREDENTIAL_WITHDRAWAL_REQUIRES_RUNTIME_RETIREMENT",
          );
        });
        await request(
          "POST",
          `${path}/stop?expectedActiveRevisionId=${revision.id}`,
          undefined,
          202,
          box.app,
        );
        const stop = await pool.query<{ id: string }>(
          "SELECT idempotency_key AS id FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped'",
          [namespaceId, agent.id],
        );
        assert.equal(stop.rowCount, 1);
        const key = stop.rows[0]!.id;
        const workerName = `explicit-stop-${randomUUID()}`;
        const workerPool = new pg.Pool({
          connectionString: databaseUrl,
          application_name: workerName,
          options: "-c default_transaction_isolation=repeatable\\ read",
        });
        const blocker = await pool.connect();
        try {
          await blocker.query("BEGIN");
          const locked = await blocker.query<{ pid: number }>(
            `SELECT pg_backend_pid() AS pid FROM occ.credential_withdrawals
           WHERE namespace_id=$1 AND revision_id=$2 AND credential_source_id=$3 AND state='pending' FOR UPDATE`,
            [namespaceId, revision.id, direct.id],
          );
          assert.equal(locked.rowCount, 1);
          const scanPid = locked.rows[0]!.pid;
          await withWorker(
            box.drivers,
            async () => {
              try {
                const { rows } = await workerPool.query("SHOW default_transaction_isolation");
                assert.equal(rows[0].default_transaction_isolation, "repeatable read");
                const blockedAttemptId = await withdrawBehindRetirementScan({
                  pid: scanPid,
                  releaseScan: () => blocker.query("ROLLBACK"),
                  revision,
                  sourceId: model.id,
                  app: box.app,
                  harness,
                  workerName,
                  workKey: key,
                  whileBlocked: async () => {
                    assert.equal((await read(direct.id))?.state, "revoked");
                    assert.equal(await read(model.id), undefined);
                    const before = await state.read((view) =>
                      view.agents.findAgent(namespaceId, agent.id),
                    );
                    assert.equal(before?.status, "active");
                    assert.equal(before.desiredRuntimeState, "stopped");
                    assert.equal(before.activeRevisionId, revision.id);
                  },
                });
                const stopped = await waitForStopWork(agent.id);
                assert.equal(stopped.id, key);
                assert.equal(stopped.state, "succeeded", stopped.reason_code ?? "");
                assert.equal((await queue.findWork(key))?.auditAttemptId, blockedAttemptId);
                const after = await request("GET", path, undefined, 200, box.app);
                assert.equal(after.activeRevisionId ?? undefined, undefined);
                const late = await read(model.id);
                assert.equal(
                  late?.state,
                  "revoked",
                  "explicit Stop must close the late withdrawal before clearing the active pointer",
                );
                assert.equal(late.lastReason, "WITHDRAWAL_REVISION_RETIRED");
                assert.ok(late.completedAt);
                await waitUntil("late withdrawal work to finish", drained);
                const audit = await pool.query(
                  `SELECT outcome, details->>'reasonCode' AS reason FROM occ.audit_events
           WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw'
             AND details->>'revisionId'=$3 AND details->'credentialSourceIds' ? $4`,
                  [namespaceId, agent.id, revision.id, model.id],
                );
                assert.deepEqual(audit.rows, [
                  { outcome: "success", reason: "WITHDRAWAL_REVISION_RETIRED" },
                ]);
                const latest = await pool.query(
                  `SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2
           AND revision_id=$3 AND agent_target='credentials_withdrawn' ORDER BY created_at DESC LIMIT 1`,
                  [namespaceId, agent.id, revision.id],
                );
                assert.deepEqual(latest.rows[0], {
                  state: "succeeded",
                  reason_code: "RECONCILE_SUCCEEDED",
                });
              } finally {
                await blocker.query("ROLLBACK");
              }
            },
            1,
            workerPool,
          );
        } finally {
          blocker.release(true);
        }
      },
    );

    await t.test(
      "a missing tenant Namespace cannot confirm a mixed Gateway and Proxy withdrawal",
      async () => {
        const retirementClients = Reflect.get(compute, "apiClients");
        assert.ok(Reflect.set(compute, "apiClients", admissionClients));
        const mixedSource = await createStaticSource("Mixed Gateway and Proxy Source", {
          config: { provider_preset: "openai" },
        });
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
        const mixedAgent = await createDedicatedAgent("Mixed Gateway and Proxy Agent", {
          configurationId: mixedConfiguration.id,
          sourceId: mixedSource.id,
        });
        const mixedAgentPath = `${base}/agents/${mixedAgent.id}`;
        await setNetworkingAdditions(mixedAgent.id, [grant], 1, true);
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
        stopTransport.objects.set(
          stopTransport.key("ConfigMap", mixedTargetName),
          buildCredentialTarget(
            mixedRevision,
            mixedTargetName,
            mixedSandboxId,
            "controlled-mixed-target",
          ),
        );
        const mixedSandboxName = sandbox.harnessResource!({
          namespace: placedNamespace,
          revision: mixedRevision,
        }).resourceName;
        const mixedProvider = openShellCredentialProviderName(
          mixedRevision.credentialDeployment.bindings[0]!,
        );
        nativeTransport.seed(mixedSource.id, mixedProvider);
        nativeTransport.seedSandbox(mixedRevision, mixedSandboxName, mixedSandboxId);
        await deferReconcileWork(mixedRevision);
        await activateRevisionDirectly(mixedRevision);
        const mixedWithdrawal = `${mixedAgentPath}/credential-sources/${mixedSource.id}`;
        await request("POST", `${mixedWithdrawal}/withdraw`, undefined, 202);
        nativeTransport.effectivePolicyPermissive = true;
        try {
          await withWorker(runtime, async () => {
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
            await request("POST", `${mixedAgentPath}/stop`, undefined, 202);
            const stopped = await waitForStopWork(
              mixedAgent.id,
              "the mixed Agent Stop work to settle",
            );
            assert.equal(stopped.state, "failed_permanent", stopped.reason_code ?? "");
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
            const retried = await waitForStopWork(
              mixedAgent.id,
              "the mixed Agent Stop work to settle",
            );
            assert.equal(retried.state, "succeeded", retried.reason_code ?? "");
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
              await nativeTransport.client.getProvider(
                kubernetesNamespace,
                mixedProvider,
                t.signal,
              ),
              "per-Agent revocation does not claim Source-owned Provider custody was erased",
            );
            const { rows: confirmation } = await pool.query(
              "SELECT actor_id, details->>'revisionId' AS revision_id FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw' AND outcome='success'",
              [namespaceId, mixedAgent.id],
            );
            assert.deepEqual(confirmation, [
              { actor_id: principal.id, revision_id: mixedRevision.id },
            ]);
          });
        } finally {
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
        const agent = await createDedicatedAgent("Gateway binding removed, Proxy retained", {
          configurationId: configuration.id,
        });
        const agentPath = `${base}/agents/${agent.id}`;
        await setNetworkingAdditions(agent.id, [grant], 1, true);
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
              binary: ANY_EXECUTABLE,
              host: grant.host,
              ports: grant.ports,
              requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
            },
          ];
          assert.deepEqual(next.credentialDeployment.injectionPolicies, [
            {
              bindingRef: "model",
              allowedRequests: requests.map((request) => ({
                ...request,
                presentation: { header: "authorization" },
              })),
            },
          ]);
          assert.deepEqual(
            next.credentialDeployment.injectionPolicies,
            revision.credentialDeployment.injectionPolicies,
          );
          // The saved exact rule loses port 443 to the model route, so only the route remains.
          assert.deepEqual(next.credentialDeployment.networkAccessPolicy.allowed, requests);
        } finally {
          assert.ok(Reflect.set(compute, "apiClients", retirementClients));
        }
      },
    );

    await t.test(
      "direct template-associated Credential Sources enforce AC-1 admission and isolation",
      async (sub) => {
        const issuer = "https://oauth.direct.example";
        const tokenUrl = `${issuer}/token`;
        const movedIssuer = "https://oauth-moved.direct.example";
        const oauthIssuer = oauthIssuerWithTransport({
          resolveHost: async () => [{ address: "1.1.1.1", family: 4 }],
          async fetchMetadata(value) {
            const url = new URL(String(value));
            if (url.origin === issuer || url.origin === movedIssuer) {
              return Response.json({
                issuer: url.origin,
                authorization_endpoint: `${url.origin}/authorize`,
                token_endpoint: `${url.origin}/token`,
                revocation_endpoint: `${url.origin}/revoke`,
                response_types_supported: ["code"],
                token_endpoint_auth_methods_supported: [
                  "none",
                  "client_secret_basic",
                  "client_secret_post",
                ],
              });
            }
            return new Response(null, { status: 404 });
          },
        });

        const createdDirectNamespace = await inject("POST", "/namespaces", {
          name: `Direct ${randomUUID()}`,
        });
        assert.equal(createdDirectNamespace.statusCode, 201, createdDirectNamespace.body);
        const directNamespaceId: string = createdDirectNamespace.json().data.id;
        scannedNamespaces.push(directNamespaceId);
        await controller.handleNamespaceLifecycle(principal.id, directNamespaceId, "ready");
        const directBase = `/namespaces/${directNamespaceId}`;
        const directKubeNs = core.addNamespace(directNamespaceId);
        Object.assign(core.namespaces.get(directKubeNs)!, {
          apiVersion: "v1",
          kind: "Namespace",
        });

        const openclawConfigValues = createHarnessConfiguration("openclaw", "gpt-4.1");
        const openclawConfigRes = await inject("POST", `${directBase}/configurations`, {
          kind: "agent",
          values: openclawConfigValues,
        });
        assert.equal(openclawConfigRes.statusCode, 201, openclawConfigRes.body);
        const openclawConfigurationId: string = openclawConfigRes.json().data.id;

        const codexConfigRes = await inject("POST", `${directBase}/configurations`, {
          kind: "agent",
          values: createHarnessConfiguration("codex", "gpt-5.4"),
        });
        assert.equal(codexConfigRes.statusCode, 201, codexConfigRes.body);
        const codexConfigurationId: string = codexConfigRes.json().data.id;

        const crmGrant = {
          id: "crm-api",
          binary: "/usr/bin/curl",
          host: "api.crm.example",
          ports: [{ from: 80, to: 445 }],
        };
        const crmAlternateGrant = {
          id: "crm-api-alt",
          binary: "/usr/local/bin/node",
          host: "api.crm.example",
          ports: [{ from: 443, to: 443 }],
        };
        const crmWildcardGrant = {
          id: "crm-wildcard",
          binary: "/usr/bin/curl",
          host: "*.crm.example",
          ports: [{ from: 443, to: 443 }],
        };
        const crmGlobGrant = {
          id: "crm-glob",
          binary: "/usr/bin/*",
          host: "api.crm.example",
          ports: [{ from: 443, to: 443 }],
        };
        const crmWildcardOtherPortGrant = {
          id: "crm-wildcard-8443",
          binary: "/usr/bin/curl",
          host: "*.crm.example",
          ports: [{ from: 8443, to: 8443 }],
        };
        const billingGrant = {
          id: "billing-api",
          binary: "/usr/bin/curl",
          host: "api.billing.example",
          ports: [{ from: 443, to: 443 }],
        };
        const directInstallation = {
          ...buildSandboxInstallation(),
          sandboxNetworkPolicyCeiling: [
            {
              id: "openclaw-model",
              binary: "/usr/local/bin/node",
              host: "api.openai.com",
              ports: [{ from: 443, to: 443 }],
            },
            {
              id: "codex-model",
              binary: OPEN_SHELL_CODEX_BINARIES[0],
              host: "api.openai.com",
              ports: [{ from: 443, to: 443 }],
            },
            customCodexGrant,
            crmGrant,
            crmAlternateGrant,
            crmWildcardGrant,
            crmGlobGrant,
            crmWildcardOtherPortGrant,
            billingGrant,
            slackGrant,
          ],
          runtime: { nativeWorkerSupport: "custom-image" },
        };
        const directBaseline =
          directInstallation.drivers.sandbox.configuration.policy.networkPolicies[0]!;
        directBaseline.name = "baseline";
        directBaseline.endpoints[0]!.host = "baseline.example.test";

        const directTransport = await controlledRetirementTransport(
          sub,
          directNamespaceId,
          directKubeNs,
        );
        const directRuntime = await loadSelectedOpenShellAgentInstallation(sub, {
          installation: directInstallation,
          computeId: controller.selectedDriver("compute").id,
          tokenServiceId: "occ",
          core,
          gatewayClient: directTransport.client,
        });

        function buildStagedController(overrides: {
          readonly supportsCredentialDeployment?: NonNullable<
            ConstructorParameters<typeof OpenClawController>[1]
          >["supportsCredentialDeployment"];
          readonly agentModelGrant?: NonNullable<
            ConstructorParameters<typeof OpenClawController>[1]
          >["agentModelGrant"];
        }) {
          const staged = new OpenClawController(controller.installation, {
            state,
            ...installationControllerOptions(directRuntime.installation),
            oauthIssuer,
            credentialSourceDelivery: credentialSourceDeliveryBinding(directRuntime),
            namespaceLifecycleBindings: directRuntime.namespaceLifecycleBindings,
            backends: directRuntime.installation.backend,
            recordOperations: true,
            ...(overrides.supportsCredentialDeployment === undefined
              ? {}
              : { supportsCredentialDeployment: overrides.supportsCredentialDeployment }),
            ...(overrides.agentModelGrant === undefined
              ? {}
              : { agentModelGrant: overrides.agentModelGrant }),
          });
          for (const capability of ["iam", "configuration", "secret"] as const) {
            const selected = controller.selectedDriver(capability);
            staged.registerDriver(selected);
            staged.selectDriver(capability, selected.id);
          }
          staged.registerDriver(directRuntime.computeDriver);
          staged.selectDriver("compute", directRuntime.computeDriver.id);
          installSelectedSandboxDrivers(staged, directRuntime);
          staged.registerDriver(owner);
          staged.selectDriver("token_service", owner.id);
          staged.installPluginDrivers([new OCCPluginDriver()]);
          return staged;
        }

        const defaultOpenShellController = buildStagedController({});
        assert.equal(
          await defaultOpenShellController.activateTokenServiceInstance(owner.id, storeIdentity),
          instanceId,
        );
        const defaultOpenShellApp = createApp(defaultOpenShellController);

        const admissionController = buildStagedController({
          supportsCredentialDeployment: () => true,
        });
        assert.equal(
          await admissionController.activateTokenServiceInstance(owner.id, storeIdentity),
          instanceId,
        );
        const admissionApp = createApp(admissionController);

        const wholeAgentController = buildStagedController({
          agentModelGrant: () => STOCK_RESPONSES_MATCH,
          supportsCredentialDeployment: () => true,
        });
        assert.equal(
          await wholeAgentController.activateTokenServiceInstance(owner.id, storeIdentity),
          instanceId,
        );
        const wholeAgentApp = createApp(wholeAgentController);

        const directRequest = async (
          method: string,
          path: string,
          body: object | undefined,
          expectedStatus: number,
          targetApp = admissionApp,
        ) => {
          const res = remember(await inject(method, path, body, targetApp));
          assert.equal(res.statusCode, expectedStatus, `${method} ${path}: ${res.body}`);
          return expectedStatus === 204 ? undefined : res.json();
        };

        const createDirectStaticSource = async (
          name: string,
          options: { config?: object; connectionTemplateId?: string },
        ) => {
          const secret = randomUUID();
          material.push(secret);
          return (
            await directRequest(
              "POST",
              `${directBase}/credential-sources`,
              { name, type: "static", ...options, secret },
              201,
            )
          ).data;
        };

        // 1. Create model Source (OpenAI preset).
        const modelSource = await createDirectStaticSource("Direct Model Source", {
          config: { provider_preset: "openai" },
        });

        // 2. Enroll a static direct Source against the initial CRM Template.
        const crmTemplateV1 = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "CRM API",
              mode: "static",
              destinations: [{ method: "GET", host: "api.crm.example", port: 443, path: "/v1/**" }],
            },
            201,
          )
        ).data;
        const crmSource = await createDirectStaticSource("CRM Direct Source", {
          connectionTemplateId: crmTemplateV1.id,
        });

        // 3. Create configured manual OAuth Template with explicit HTTP methods and active consent Source.
        const oauthClient = (
          await directRequest(
            "POST",
            "/credential-clients",
            {
              namespaceId: directNamespaceId,
              kind: "oauth2",
              displayName: "Billing Client",
              issuer,
              allowedTokenUrls: [tokenUrl],
              clientId: `client-${randomUUID()}`,
              tokenEndpointAuthMethod: "client_secret_post",
              clientSecret: randomUUID(),
            },
            201,
          )
        ).data;
        const billingSettings = (methods: string[]) => ({
          mode: "manual",
          issuer,
          authorizationUrl: `${issuer}/authorize`,
          tokenUrl,
          scopes: ["billing:read", "billing:write"],
          authorizationParameters: {},
          destinations: [
            { host: "api.billing.example", port: 443, path: "/v2/invoices/**", methods },
          ],
        });
        const billingTemplate = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "Billing Manual OAuth API",
              ...billingSettings(["GET"]),
            },
            201,
          )
        ).data;
        assert.equal(billingTemplate.current.configured, true);
        assert.equal(billingTemplate.current.useSharedCallback, false);
        const billingSource = await owner.createSource(
          {
            type: "oauth2-refresh-token",
            namespaceId: directNamespaceId,
            name: "Billing OAuth Direct Source",
            connectionTemplateId: billingTemplate.id,
            credentialClientId: oauthClient.id,
            consent: {
              kind: "connection_template",
              version: billingTemplate.current.version,
              ownerPrincipalId: principal.id,
            },
            grant: {
              accessToken: randomUUID(),
              refreshToken: randomUUID(),
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              requestedScopes: ["billing:read"],
              grantedScopes: ["billing:read"],
            },
          },
          AbortSignal.timeout(5_000),
        );

        // 4. Negative Templates & Sources for qualification tests.
        const wildcardMethodTemplate = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "Wildcard Method Static",
              mode: "static",
              destinations: [{ method: "*", host: "api.crm.example", port: 443, path: "/v1/**" }],
            },
            201,
          )
        ).data;
        const wildcardMethodSource = await createDirectStaticSource("Wildcard Method Source", {
          connectionTemplateId: wildcardMethodTemplate.id,
        });

        const non443Template = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "Non-443 Static",
              mode: "static",
              destinations: [
                { method: "GET", host: "api.crm.example", port: 8443, path: "/v1/**" },
              ],
            },
            201,
          )
        ).data;
        const non443Source = await createDirectStaticSource("Non-443 Source", {
          connectionTemplateId: non443Template.id,
        });

        const ipv4Template = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "IPv4 Static",
              mode: "static",
              destinations: [{ method: "GET", host: "10.0.0.10", port: 443, path: "/v1/**" }],
            },
            201,
          )
        ).data;
        const ipv4Source = await createDirectStaticSource("IPv4 Source", {
          connectionTemplateId: ipv4Template.id,
        });

        const percentTemplate = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "Percent-escaped Static",
              mode: "static",
              destinations: [
                { method: "GET", host: "api.crm.example", port: 443, path: "/v1/my%20report" },
              ],
            },
            201,
          )
        ).data;
        const percentSource = await createDirectStaticSource("Percent-escaped Source", {
          connectionTemplateId: percentTemplate.id,
        });

        const pluginOnlyOAuthTemplate = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "Plugin-Only Manual OAuth",
              mode: "manual",
              issuer,
              authorizationUrl: `${issuer}/authorize`,
              tokenUrl,
              scopes: ["read"],
              authorizationParameters: {},
              destinations: [{ host: "api.billing.example", port: 443, path: "/v2/**" }],
            },
            201,
          )
        ).data;
        const pluginOnlyOAuthSource = await owner.createSource(
          {
            type: "oauth2-refresh-token",
            namespaceId: directNamespaceId,
            name: "Plugin-Only OAuth Source",
            connectionTemplateId: pluginOnlyOAuthTemplate.id,
            credentialClientId: oauthClient.id,
            consent: {
              kind: "connection_template",
              version: pluginOnlyOAuthTemplate.current.version,
              ownerPrincipalId: principal.id,
            },
            grant: {
              accessToken: randomUUID(),
              refreshToken: randomUUID(),
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              requestedScopes: ["read"],
              grantedScopes: ["read"],
            },
          },
          AbortSignal.timeout(5_000),
        );

        const unverifiedOAuthTemplate = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "Unverified Manual OAuth",
              mode: "manual",
              issuer,
              authorizationUrl: `${issuer}/authorize`,
              tokenUrl,
              scopes: ["read"],
              authorizationParameters: {},
              destinations: [
                { host: "api.billing.example", port: 443, path: "/v2/**", methods: ["GET"] },
              ],
            },
            201,
          )
        ).data;
        const unverifiedOAuthSource = await owner.createSource(
          {
            type: "oauth2-refresh-token",
            namespaceId: directNamespaceId,
            name: "Unverified OAuth Source",
            connectionTemplateId: unverifiedOAuthTemplate.id,
            credentialClientId: oauthClient.id,
            consent: {
              kind: "connection_template",
              version: unverifiedOAuthTemplate.current.version,
              ownerPrincipalId: principal.id,
            },
            grant: {
              accessToken: randomUUID(),
              refreshToken: randomUUID(),
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              requestedScopes: ["read"],
              grantedScopes: ["read"],
            },
          },
          AbortSignal.timeout(5_000),
        );
        await state.transact((unit) =>
          unit.connectionTemplates.updateConnectionTemplate(unverifiedOAuthTemplate.id, {
            version: {
              templateId: unverifiedOAuthTemplate.id,
              version: 2,
              mode: "manual",
              issuer,
              authorizationUrl: `${issuer}/authorize`,
              tokenUrl,
              scopes: ["read"],
              authorizationParameters: {},
              destinations: [
                { host: "api.billing.example", port: 443, path: "/v2/**", methods: ["GET"] },
              ],
              configured: false,
              useSharedCallback: false,
              createdAt: new Date().toISOString(),
            },
          }),
        );

        const mcpTemplateId = `ctp_${randomUUID()}`;
        const mcpTemplate = await state.transact((unit) =>
          unit.connectionTemplates.createConnectionTemplate({
            id: mcpTemplateId,
            namespaceId: directNamespaceId,
            displayName: "MCP Discovery Template",
            createdAt: new Date().toISOString(),
            current: {
              templateId: mcpTemplateId,
              version: 1,
              mode: "mcp_discovery",
              issuer,
              authorizationUrl: `${issuer}/authorize`,
              tokenUrl,
              scopes: ["read"],
              authorizationParameters: {},
              destinations: [{ host: "mcp.example.test", port: 443, path: "/mcp" }],
              mcp: {
                serverUrl: "https://mcp.example.test/mcp",
                resource: "https://mcp.example.test",
              },
              observed: {
                serverUrl: "https://mcp.example.test/mcp",
                resource: "https://mcp.example.test",
                issuers: [issuer],
                requestedScopes: ["read"],
                issuer,
                authorizationUrl: `${issuer}/authorize`,
                tokenUrl,
                tokenEndpointAuthMethods: ["client_secret_post"],
              },
              configured: true,
              useSharedCallback: false,
              createdAt: new Date().toISOString(),
            },
          }),
        );
        const mcpSource = await owner.createSource(
          {
            type: "oauth2-refresh-token",
            namespaceId: directNamespaceId,
            name: "MCP Discovery Source",
            connectionTemplateId: mcpTemplate.id,
            credentialClientId: oauthClient.id,
            consent: {
              kind: "connection_template",
              version: 1,
              ownerPrincipalId: principal.id,
            },
            grant: {
              accessToken: randomUUID(),
              refreshToken: randomUUID(),
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              requestedScopes: ["read"],
              grantedScopes: ["read"],
            },
          },
          AbortSignal.timeout(5_000),
        );

        // 5. Draft validation & authorization rejection checks.
        const directRoleId = `role-${randomUUID()}`;
        await pool.query(
          "INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)",
          [
            directRoleId,
            "Limited direct author",
            JSON.stringify([
              { action: "create", resourceKind: "agent" },
              { action: "read", resourceKind: "configuration" },
              { action: "read", resourceKind: "namespace" },
            ]),
          ],
        );
        const memberEmail = `direct-member-${randomUUID()}@example.test`;
        const memberPassword = randomUUID();
        const memberAccount = (
          await directRequest(
            "POST",
            "/api/auth/accounts",
            {
              name: "Direct member",
              email: memberEmail,
              password: memberPassword,
              roleId: directRoleId,
            },
            201,
            app,
          )
        ).data;
        await pool.query(
          "INSERT INTO occ.iam_access_bindings (id,namespace_id,identity_subject_id,role_id) VALUES ($1,$2,$3,$4)",
          [`binding-${randomUUID()}`, directNamespaceId, memberAccount.principalId, directRoleId],
        );
        const memberSession = await signInToControllerApp(admissionApp, {
          email: memberEmail,
          password: memberPassword,
        });
        const unauthorizedDraft = await admissionApp.inject({
          method: "POST",
          url: `${directBase}/agents`,
          headers: {
            host: new URL(memberSession.origin).host,
            ...authenticatedHeaders(memberSession),
          },
          payload: {
            name: `Unauthorized direct ${randomUUID()}`,
            configurationId: openclawConfigurationId,
            executionMode: "dedicated",
            credentialSources: [{ sourceId: crmSource.id, environment: "CRM_API_TOKEN" }],
          },
        });
        assert.equal(unauthorizedDraft.statusCode, 403, unauthorizedDraft.body);

        // 403-before-400/409 ordering: grant member operate on crmSource & ipv4Source only,
        // NOT billingSource. Invalid earlier bindings must never bypass 403 on billingSource.
        const directOperateRoleId = `role-op-${randomUUID()}`;
        await pool.query(
          "INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)",
          [
            directOperateRoleId,
            "Direct source operator",
            JSON.stringify([{ action: "operate", resourceKind: "credential_source" }]),
          ],
        );
        for (const allowedSourceId of [crmSource.id, ipv4Source.id]) {
          await pool.query(
            `INSERT INTO occ.iam_access_bindings
               (id,namespace_id,identity_subject_id,role_id,resource_kind,resource_id)
             VALUES ($1,$2,$3,$4,'credential_source',$5)`,
            [
              `binding-${randomUUID()}`,
              directNamespaceId,
              memberAccount.principalId,
              directOperateRoleId,
              allowedSourceId,
            ],
          );
        }
        for (const [label, credentialSources] of [
          [
            "400-inducing missing env before unauthorized Source",
            [
              { sourceId: crmSource.id },
              { sourceId: billingSource.id, environment: "BILLING_API_TOKEN" },
            ],
          ],
          [
            "409-inducing invalid Template before unauthorized Source",
            [
              { sourceId: ipv4Source.id, environment: "IPV4_TOKEN" },
              { sourceId: billingSource.id, environment: "BILLING_API_TOKEN" },
            ],
          ],
        ] as const) {
          const orderedDenial = await admissionApp.inject({
            method: "POST",
            url: `${directBase}/agents`,
            headers: {
              host: new URL(memberSession.origin).host,
              ...authenticatedHeaders(memberSession),
            },
            payload: {
              name: `Ordered 403 ${randomUUID()}`,
              configurationId: openclawConfigurationId,
              executionMode: "dedicated",
              credentialSources,
            },
          });
          assert.equal(orderedDenial.statusCode, 403, `${label}: ${orderedDenial.body}`);
        }

        // Cross-Namespace Source and cross-Namespace Template rejection (404).
        const foreignDirectNsRes = await inject("POST", "/namespaces", {
          name: `Foreign Direct ${randomUUID()}`,
        });
        assert.equal(foreignDirectNsRes.statusCode, 201, foreignDirectNsRes.body);
        const foreignDirectNamespaceId: string = foreignDirectNsRes.json().data.id;
        scannedNamespaces.push(foreignDirectNamespaceId);
        await controller.handleNamespaceLifecycle(principal.id, foreignDirectNamespaceId, "ready");
        const foreignDirectTemplate = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: foreignDirectNamespaceId,
              displayName: "Foreign Direct API",
              mode: "static",
              destinations: [
                { method: "GET", host: "api.foreign.example", port: 443, path: "/v1/**" },
              ],
            },
            201,
          )
        ).data;
        const foreignSourceMaterial = randomUUID();
        material.push(foreignSourceMaterial);
        await directRequest(
          "POST",
          `${directBase}/credential-sources`,
          {
            name: "Cross-Namespace Template Source",
            type: "static",
            connectionTemplateId: foreignDirectTemplate.id,
            secret: foreignSourceMaterial,
          },
          404,
        );
        const foreignDirectSource = (
          await directRequest(
            "POST",
            `/namespaces/${foreignDirectNamespaceId}/credential-sources`,
            {
              name: "Foreign Direct Source",
              type: "static",
              connectionTemplateId: foreignDirectTemplate.id,
              secret: foreignSourceMaterial,
            },
            201,
          )
        ).data;
        await directRequest(
          "POST",
          `${directBase}/agents`,
          {
            name: `Cross-NS Source ${randomUUID()}`,
            configurationId: openclawConfigurationId,
            executionMode: "dedicated",
            credentialSources: [
              { sourceId: foreignDirectSource.id, environment: "FOREIGN_API_TOKEN" },
            ],
          },
          404,
        );

        // Duplicate sourceId with distinct environment names -> 400 INVALID_REQUEST.
        const duplicateSourceIdRes = await directRequest(
          "POST",
          `${directBase}/agents`,
          {
            name: `Duplicate sourceId ${randomUUID()}`,
            configurationId: openclawConfigurationId,
            executionMode: "dedicated",
            credentialSources: [
              { sourceId: crmSource.id, environment: "CRM_PRIMARY_TOKEN" },
              { sourceId: crmSource.id, environment: "CRM_SECONDARY_TOKEN" },
            ],
          },
          400,
        );
        assert.equal(duplicateSourceIdRes.error.code, "INVALID_REQUEST");

        // Bidirectional OpenClaw env alias collisions between two direct bindings -> 400.
        for (const [firstEnv, secondEnv] of [
          ["Z_AI_API_KEY", "ZAI_API_KEY"],
          ["ZAI_API_KEY", "Z_AI_API_KEY"],
        ] as const) {
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Direct alias pair ${firstEnv} ${randomUUID()}`,
              configurationId: openclawConfigurationId,
              executionMode: "dedicated",
              credentialSources: [
                { sourceId: crmSource.id, environment: firstEnv },
                { sourceId: billingSource.id, environment: secondEnv },
              ],
            },
            400,
          );
        }

        // Missing environment on direct template Source -> 400.
        await directRequest(
          "POST",
          `${directBase}/agents`,
          {
            name: `Missing env ${randomUUID()}`,
            configurationId: openclawConfigurationId,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: modelSource.id },
            credentialSources: [{ sourceId: modelSource.id }, { sourceId: crmSource.id }],
          },
          400,
        );

        // Duplicate environment across two direct Sources -> 400.
        await directRequest(
          "POST",
          `${directBase}/agents`,
          {
            name: `Duplicate env ${randomUUID()}`,
            configurationId: openclawConfigurationId,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: modelSource.id },
            credentialSources: [
              { sourceId: modelSource.id },
              { sourceId: crmSource.id, environment: "SHARED_TOKEN" },
              { sourceId: billingSource.id, environment: "SHARED_TOKEN" },
            ],
          },
          400,
        );

        // Denylisted environment names -> 400.
        for (const blockedEnv of [
          "PATH",
          "LD_PRELOAD",
          "OCE_DIRECT_API_0",
          "GITHUB_TOKEN",
          "OPENAI_API_KEY",
          "OPENCLAW_STATE_DIR",
          "GIT_SSH_COMMAND",
        ]) {
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Blocked env ${blockedEnv} ${randomUUID()}`,
              configurationId: openclawConfigurationId,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: blockedEnv },
              ],
            },
            400,
          );
        }

        // Forbidden environment on harnessAuth.sourceId (preset model Source AND template-associated Source) -> 400.
        await directRequest(
          "POST",
          `${directBase}/agents`,
          {
            name: `Env on preset model ${randomUUID()}`,
            configurationId: openclawConfigurationId,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: modelSource.id },
            credentialSources: [{ sourceId: modelSource.id, environment: "MODEL_ALIAS" }],
          },
          400,
        );
        await directRequest(
          "POST",
          `${directBase}/agents`,
          {
            name: `Env on template model ${randomUUID()}`,
            configurationId: openclawConfigurationId,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: crmSource.id },
            credentialSources: [{ sourceId: crmSource.id, environment: "CRM_API_TOKEN" }],
          },
          400,
        );

        // Invalid Templates rejected on draft save (409).
        for (const [label, badSource] of [
          ["wildcard method", wildcardMethodSource],
          ["non-443 port", non443Source],
          ["IPv4 host", ipv4Source],
          ["percent-escaped path", percentSource],
          ["manual OAuth without methods", pluginOnlyOAuthSource],
          ["unverified manual OAuth", unverifiedOAuthSource],
          ["mcp_discovery", mcpSource],
        ] as const) {
          const res = await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Bad template ${label} ${randomUUID()}`,
              configurationId: openclawConfigurationId,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: badSource.id, environment: "BAD_TEMPLATE_TOKEN" },
              ],
            },
            409,
          );
          assert.equal(res.error.code, "RESOURCE_CONFLICT", label);
          if (badSource === percentSource) {
            assert.match(res.error.message, /without percent-escapes/);
          }
        }

        // The Source list marks the same Sources, so the Console offers only attachable ones.
        const listedSources = (
          await directRequest("GET", `${directBase}/credential-sources`, undefined, 200)
        ).data as { id: string; directCapable?: boolean }[];
        const directCapable = (source: { id: string }) =>
          listedSources.find(({ id }) => id === source.id)?.directCapable;
        assert.equal(directCapable(crmSource), true, "static direct Source");
        assert.equal(directCapable(billingSource), true, "manual OAuth direct Source");
        assert.equal(directCapable(modelSource), undefined, "Source without a Template");
        for (const [label, badSource] of [
          ["wildcard method", wildcardMethodSource],
          ["non-443 port", non443Source],
          ["IPv4 host", ipv4Source],
          ["percent-escaped path", percentSource],
          ["manual OAuth without methods", pluginOnlyOAuthSource],
          ["unverified manual OAuth", unverifiedOAuthSource],
          ["mcp_discovery", mcpSource],
        ] as const) {
          assert.equal(directCapable(badSource), false, label);
        }

        // Configuration secretBindings env collision on createAgent (409) & updateAgent (409).
        const secretBindingConfig = (
          await directRequest(
            "POST",
            `${directBase}/configurations`,
            {
              kind: "agent",
              values: { ...openclawConfigValues, cron: { webhookToken: "${CRM_API_TOKEN}" } },
              secretBindings: {
                CRM_API_TOKEN: {
                  source: {
                    kind: "credential_source",
                    namespaceId: directNamespaceId,
                    id: modelSource.id,
                  },
                },
              },
            },
            201,
          )
        ).data;
        await directRequest(
          "POST",
          `${directBase}/agents`,
          {
            name: `Secret binding collision ${randomUUID()}`,
            configurationId: secretBindingConfig.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: modelSource.id },
            credentialSources: [
              { sourceId: modelSource.id },
              { sourceId: crmSource.id, environment: "CRM_API_TOKEN" },
            ],
          },
          409,
        );

        // Bidirectional secretBindings <-> direct env alias collisions (Z_AI_API_KEY <-> ZAI_API_KEY) -> 409.
        for (const [secretKey, directEnv] of [
          ["Z_AI_API_KEY", "ZAI_API_KEY"],
          ["ZAI_API_KEY", "Z_AI_API_KEY"],
        ] as const) {
          const aliasSecretConfig = (
            await directRequest(
              "POST",
              `${directBase}/configurations`,
              {
                kind: "agent",
                values: { ...openclawConfigValues, cron: { webhookToken: `\${${secretKey}}` } },
                secretBindings: {
                  [secretKey]: {
                    source: {
                      kind: "credential_source",
                      namespaceId: directNamespaceId,
                      id: modelSource.id,
                    },
                  },
                },
              },
              201,
            )
          ).data;
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Secret alias collision ${secretKey} ${randomUUID()}`,
              configurationId: aliasSecretConfig.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: directEnv },
              ],
            },
            409,
          );
        }

        // 6. Save valid Dedicated OpenClaw draft with static + manual OAuth direct Sources.
        const openclawAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Direct OpenClaw ${randomUUID()}`,
              configurationId: openclawConfigurationId,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: "CRM_API_TOKEN" },
                { sourceId: billingSource.id, environment: "BILLING_API_TOKEN" },
              ],
            },
            201,
          )
        ).data;
        assert.deepEqual(openclawAgent.credentialSources, [
          { sourceId: modelSource.id },
          { sourceId: crmSource.id, environment: "CRM_API_TOKEN" },
          { sourceId: billingSource.id, environment: "BILLING_API_TOKEN" },
        ]);

        // Switching harnessAuth onto a retained direct Source with environment via PATCH -> 400.
        await directRequest(
          "PATCH",
          `${directBase}/agents/${openclawAgent.id}`,
          {
            configurationId: openclawConfigurationId,
            harnessAuth: { method: "credential_source", sourceId: crmSource.id },
          },
          400,
        );

        // Updating to a Configuration whose secretBindings collide with retained direct env -> 409.
        await directRequest(
          "PATCH",
          `${directBase}/agents/${openclawAgent.id}`,
          { configurationId: secretBindingConfig.id },
          409,
        );

        // A Secret binding added to the Configuration after the draft was saved refuses only
        // updates that change the Sources or the Configuration; deployment checks it again.
        const laterBindingConfig = (
          await directRequest(
            "POST",
            `${directBase}/configurations`,
            { kind: "agent", values: openclawConfigValues },
            201,
          )
        ).data;
        const laterBindingAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Later Secret binding ${randomUUID()}`,
              configurationId: laterBindingConfig.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: "CRM_API_TOKEN" },
              ],
            },
            201,
          )
        ).data;
        await directRequest(
          "PATCH",
          `${directBase}/configurations/${laterBindingConfig.id}`,
          {
            values: { ...openclawConfigValues, cron: { webhookToken: "${CRM_API_TOKEN}" } },
            secretBindings: {
              CRM_API_TOKEN: {
                source: {
                  kind: "credential_source",
                  namespaceId: directNamespaceId,
                  id: modelSource.id,
                },
              },
            },
          },
          200,
        );
        await directRequest(
          "PATCH",
          `${directBase}/agents/${laterBindingAgent.id}`,
          { configurationId: laterBindingConfig.id },
          200,
        );
        await directRequest(
          "PATCH",
          `${directBase}/agents/${laterBindingAgent.id}`,
          {
            configurationId: laterBindingConfig.id,
            credentialSources: laterBindingAgent.credentialSources,
          },
          409,
        );

        // Sandbox policy editing is allowed for direct-template drafts without a staged model source.
        const directOnlyDraft = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Direct only draft ${randomUUID()}`,
              configurationId: openclawConfigurationId,
              executionMode: "dedicated",
              harnessAuth: null,
              credentialSources: [{ sourceId: crmSource.id, environment: "CRM_API_TOKEN" }],
            },
            201,
          )
        ).data;
        await directRequest(
          "PATCH",
          `${directBase}/agents/${directOnlyDraft.id}/sandbox-policy/networking/editing`,
          { enabled: true },
          200,
        );
        const savedDirectOnlyPolicy = (
          await directRequest(
            "PUT",
            `${directBase}/agents/${directOnlyDraft.id}/sandbox-policy/networking`,
            { expectedVersion: 1, additions: [crmGrant] },
            200,
          )
        ).data;
        assert.equal(savedDirectOnlyPolicy.additions.length, 1);

        // 7. On OpenShell the Template is the only approval. Every process in the Sandbox may use
        // a direct route, and each saved exact rule for its host loses port 443, whatever its
        // executable. A saved wildcard rule that covers the host is refused.
        const networkingPath = `${directBase}/agents/${openclawAgent.id}/sandbox-policy/networking`;
        const deployOpenClaw = async () => {
          const deployed = (
            await directRequest(
              "POST",
              `${directBase}/agents/${openclawAgent.id}/deploy`,
              {},
              202,
              defaultOpenShellApp,
            )
          ).data;
          const stored = await state.read((view) =>
            view.revisions.findRevision(directNamespaceId, openclawAgent.id, deployed.id),
          );
          assert.ok(stored?.credentialDeployment);
          return stored.credentialDeployment;
        };
        const directL4 = (policy: NonNullable<AgentRevision["credentialDeployment"]>) =>
          policy.networkAccessPolicy.allowed.filter(
            ({ host, requestPolicy }) =>
              requestPolicy === undefined &&
              (host === "api.crm.example" || host === "api.billing.example"),
          );

        const withoutRule = await deployOpenClaw();
        const directRoutes = withoutRule.injectionPolicies
          .filter(({ bindingRef }) => bindingRef.startsWith("credential_source:"))
          .flatMap(({ allowedRequests }) => allowedRequests);
        assert.ok(directRoutes.length >= 2);
        for (const request of directRoutes) {
          assert.equal(request.binary, ANY_EXECUTABLE);
          assert.ok(
            withoutRule.networkAccessPolicy.allowed.some((allowed) =>
              isDeepStrictEqual(allowed, injectionRequestMatch(request)),
            ),
          );
        }
        assert.deepEqual(directL4(withoutRule), []);

        await directRequest("PATCH", `${networkingPath}/editing`, { enabled: true }, 200);
        await directRequest(
          "PUT",
          networkingPath,
          {
            expectedVersion: 1,
            additions: [
              crmGrant,
              crmAlternateGrant,
              billingGrant,
              crmGlobGrant,
              crmWildcardOtherPortGrant,
            ],
          },
          200,
        );
        const withRules = await deployOpenClaw();
        // A rule that names a glob executable is an ordinary saved rule: it loses port 443 on the
        // direct host like any other. A wildcard rule that does not reach port 443 stays as saved.
        assert.deepEqual(
          withRules.networkAccessPolicy.allowed.filter(({ host }) => host === "*.crm.example"),
          [{ binary: "/usr/bin/curl", host: "*.crm.example", ports: [{ from: 8443, to: 8443 }] }],
        );
        assert.deepEqual(directL4(withRules), [
          {
            binary: "/usr/bin/curl",
            host: "api.crm.example",
            ports: [
              { from: 80, to: 442 },
              { from: 444, to: 445 },
            ],
          },
        ]);

        await directRequest(
          "PUT",
          networkingPath,
          { expectedVersion: 2, additions: [crmWildcardGrant, billingGrant] },
          200,
        );
        const wildcardDenied = await directRequest(
          "POST",
          `${directBase}/agents/${openclawAgent.id}/deploy`,
          {},
          409,
        );
        assert.equal(
          wildcardDenied.error.message,
          "A saved wildcard network rule covers a direct credential host. Make the rule exact or remove it.",
        );

        await directRequest(
          "PUT",
          networkingPath,
          { expectedVersion: 3, additions: [crmGrant, billingGrant] },
          200,
        );

        // An explicitly unsupported Sandbox/Proxy pair fails closed cleanly (409), while default
        // OpenShell composition (supportsOpenShellCredentialDeployment) admits direct bindings (202).
        const unsupportedController = buildStagedController({
          supportsCredentialDeployment: () => false,
        });
        assert.equal(
          await unsupportedController.activateTokenServiceInstance(owner.id, storeIdentity),
          instanceId,
        );
        const unsupportedPair = await directRequest(
          "POST",
          `${directBase}/agents/${openclawAgent.id}/deploy`,
          {},
          409,
          createApp(unsupportedController),
        );
        assert.match(unsupportedPair.error.message, /cannot enforce the credential source policy/);

        const admittedViaRealOpenShell = (
          await directRequest(
            "POST",
            `${directBase}/agents/${openclawAgent.id}/deploy`,
            {},
            202,
            defaultOpenShellApp,
          )
        ).data;
        assert.ok(admittedViaRealOpenShell.id);

        // Configuration.values.env collisions at admission (exact, space-padded, and normalized alias) -> 409.
        for (const [label, envValues] of [
          ["exact env.vars key", { vars: { CRM_API_TOKEN: "colliding-value" } }],
          ["space-padded env.vars key", { vars: { " CRM_API_TOKEN ": "configured-value" } }],
        ] as const) {
          const envCollisionConfig = (
            await directRequest(
              "POST",
              `${directBase}/configurations`,
              {
                kind: "agent",
                values: {
                  ...openclawConfigValues,
                  env: envValues,
                },
              },
              201,
            )
          ).data;
          await directRequest(
            "PATCH",
            `${directBase}/agents/${openclawAgent.id}`,
            { configurationId: envCollisionConfig.id },
            200,
          );
          const envCollision = await directRequest(
            "POST",
            `${directBase}/agents/${openclawAgent.id}/deploy`,
            {},
            409,
          );
          assert.match(envCollision.error.message, /distinct environment variables/, label);
        }
        await directRequest(
          "PATCH",
          `${directBase}/agents/${openclawAgent.id}`,
          { configurationId: openclawConfigurationId },
          200,
        );

        // Normalized OpenClaw env alias (Z_AI_API_KEY -> ZAI_API_KEY) collides with direct ZAI_API_KEY -> 409.
        const zaiAliasConfig = (
          await directRequest(
            "POST",
            `${directBase}/configurations`,
            {
              kind: "agent",
              values: {
                ...openclawConfigValues,
                env: { " Z_AI_API_KEY ": "configured-value" },
              },
            },
            201,
          )
        ).data;
        const zaiAliasAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `ZAI alias collision ${randomUUID()}`,
              configurationId: zaiAliasConfig.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: "ZAI_API_KEY" },
              ],
            },
            201,
          )
        ).data;
        const zaiAliasCollision = await directRequest(
          "POST",
          `${directBase}/agents/${zaiAliasAgent.id}/deploy`,
          {},
          409,
        );
        assert.match(zaiAliasCollision.error.message, /distinct environment variables/);

        // Reverse direction: config.env.ZAI_API_KEY collides with direct Z_AI_API_KEY -> 409.
        const reverseZaiConfig = (
          await directRequest(
            "POST",
            `${directBase}/configurations`,
            {
              kind: "agent",
              values: {
                ...openclawConfigValues,
                env: { ZAI_API_KEY: "configured-value" },
              },
            },
            201,
          )
        ).data;
        const reverseZaiAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Reverse ZAI alias collision ${randomUUID()}`,
              configurationId: reverseZaiConfig.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: "Z_AI_API_KEY" },
              ],
            },
            201,
          )
        ).data;
        const reverseZaiCollision = await directRequest(
          "POST",
          `${directBase}/agents/${reverseZaiAgent.id}/deploy`,
          {},
          409,
        );
        assert.match(reverseZaiCollision.error.message, /distinct environment variables/);

        // Plugin env collision at admission -> 409.
        const slackTemplate = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "Slack Static MCP",
              mode: "static",
              destinations: [
                {
                  method: "POST",
                  host: slack.endpoint.host,
                  port: slack.endpoint.port,
                  path: slack.endpoint.path,
                },
              ],
            },
            201,
          )
        ).data;
        const slackSource = await createDirectStaticSource("Slack MCP Source", {
          connectionTemplateId: slackTemplate.id,
        });
        const pluginCollisionAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Plugin env collision ${randomUUID()}`,
              configurationId: openclawConfigurationId,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: slack.credentialEnvironment },
              ],
              plugins: {
                [slack.id]: {
                  enabled: true,
                  driverPolicy: {
                    releaseSha256: slack.releaseSha256,
                    credentials: { [slack.slotId]: slackSource.id },
                  },
                },
              },
            },
            201,
          )
        ).data;
        const pluginEnvCollision = await directRequest(
          "POST",
          `${directBase}/agents/${pluginCollisionAgent.id}/deploy`,
          {},
          409,
        );
        assert.match(pluginEnvCollision.error.message, /distinct environment variables/);

        // A stored direct name that the current rule reserves is named as reserved, not as a
        // collision. Saving refuses it, so only a later rule change can leave one stored.
        const setPluginCollisionEnvironment = (environment: string) =>
          pool.query("UPDATE occ.agents SET credential_sources=$2::jsonb WHERE id=$1", [
            pluginCollisionAgent.id,
            JSON.stringify([{ sourceId: modelSource.id }, { sourceId: crmSource.id, environment }]),
          ]);
        await setPluginCollisionEnvironment("PATH");
        const reservedName = await directRequest(
          "POST",
          `${directBase}/agents/${pluginCollisionAgent.id}/deploy`,
          {},
          409,
        );
        assert.match(reservedName.error.message, /reserved environment variable name/);

        // An Agent with both a Plugin and a direct binding is not told that only the Plugin failed.
        // OpenShell enforces both, so a pair that refuses the policy stands in for a refusal.
        await setPluginCollisionEnvironment("CRM_PLUGIN_TOKEN");
        const pluginAndDirect = await directRequest(
          "POST",
          `${directBase}/agents/${pluginCollisionAgent.id}/deploy`,
          {},
          409,
          createApp(unsupportedController),
        );
        assert.match(
          pluginAndDirect.error.message,
          /cannot enforce the Plugin or credential source policy/,
        );

        // Configuration variables are reserved against direct bindings only: an Agent without
        // a direct binding keeps deploying when its Configuration names a Plugin variable.
        const pluginEnvConfig = (
          await directRequest(
            "POST",
            `${directBase}/configurations`,
            {
              kind: "agent",
              values: {
                ...openclawConfigValues,
                env: { vars: { [slack.credentialEnvironment]: "configured-value" } },
              },
            },
            201,
          )
        ).data;
        const pluginOnlyAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Plugin without direct binding ${randomUUID()}`,
              configurationId: pluginEnvConfig.id,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [{ sourceId: modelSource.id }],
              plugins: {
                [slack.id]: {
                  enabled: true,
                  driverPolicy: {
                    releaseSha256: slack.releaseSha256,
                    credentials: { [slack.slotId]: slackSource.id },
                  },
                },
              },
            },
            201,
          )
        ).data;
        await directRequest("POST", `${directBase}/agents/${pluginOnlyAgent.id}/deploy`, {}, 202);

        // Pause after the model and CRM reads. Billing is last, and its Source lock
        // lets an independent session edit either earlier Template before the recheck.
        const deploySession = await signInToControllerApp(admissionApp, adminAccount);
        const expectTemplateRace = async (
          target: { id: string; servicePrincipalId: string },
          modelId: string,
          deployBody: object,
          edit: () => Promise<void>,
        ) => {
          const effects = () =>
            Promise.all(
              [modelId, crmSource.id, billingSource.id].map((id) =>
                deploymentEffects(id, target, directNamespaceId),
              ),
            );
          const before = await effects();
          const blocker = await pool.connect();
          let deploying: Promise<Awaited<ReturnType<typeof inject>>> | undefined;
          let editing: Promise<void> | undefined;
          try {
            await blocker.query("BEGIN");
            // Allow the earlier IAM grant's FOR KEY SHARE, but block the admission Source lock.
            const held = await blocker.query(
              "SELECT pg_backend_pid() AS pid FROM occ.credential_sources WHERE id=$1 FOR NO KEY UPDATE",
              [billingSource.id],
            );
            deploying = Promise.resolve(
              admissionApp.inject({
                method: "POST",
                url: `${directBase}/agents/${target.id}/deploy`,
                headers: {
                  host: "127.0.0.1",
                  ...authenticatedHeaders(deploySession),
                  "content-type": "application/json",
                },
                payload: JSON.stringify(deployBody),
              }),
            );
            await waitUntil("deployment waiting for the Billing Source", async () => {
              const blocked = await pool.query(
                "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE '%occ.credential_sources AS cs%FOR UPDATE OF cs%'",
                [held.rows[0].pid],
              );
              return blocked.rowCount === 1;
            });
            editing = edit();
            await within(editing, "Template edits while admission waits for the Billing Source");
          } finally {
            await blocker.query("ROLLBACK");
            blocker.release();
            await Promise.allSettled([deploying, editing]);
          }
          const conflict = await deploying;
          assert.equal(conflict.statusCode, 409, conflict.body);
          assert.equal(
            conflict.json().error.message,
            "A Connection Template changed during deployment. Review the Agent before deploying.",
          );
          assert.deepEqual(await effects(), before);
        };

        // Narrow CRM before widening Billing. No committed state authorizes
        // both the old CRM routes and the new Billing methods.
        await expectTemplateRace(openclawAgent, modelSource.id, {}, async () => {
          const crmTemplateV2 = (
            await directRequest(
              "PATCH",
              `/connection-templates/${crmTemplateV1.id}`,
              {
                mode: "static",
                destinations: [
                  { method: "GET", host: "api.crm.example", port: 443, path: "/v1/contacts/**" },
                  { method: "POST", host: "api.crm.example", port: 443, path: "/v1/contacts" },
                ],
              },
              200,
            )
          ).data;
          assert.equal(crmTemplateV2.current.version, 2);

          const updated = await directRequest(
            "PATCH",
            `/connection-templates/${billingTemplate.id}`,
            billingSettings(["GET", "POST"]),
            200,
          );
          assert.equal(updated.data.current.version, 2);
        });

        // An edit still open after the final recheck holds the direct Template row: the
        // revision write refuses it without waiting instead of freezing a superseded version.
        {
          const editor = await pool.connect();
          try {
            await editor.query("BEGIN");
            const held = await editor.query(
              "SELECT id FROM occ.connection_templates WHERE id=$1 FOR UPDATE",
              [billingTemplate.id],
            );
            assert.equal(held.rowCount, 1);
            const deploying = inject(
              "POST",
              `${directBase}/agents/${openclawAgent.id}/deploy`,
              {},
              admissionApp,
            );
            await within(deploying, "deployment must not wait on the editing transaction");
            const conflict = remember(await deploying);
            assert.equal(conflict.statusCode, 409, conflict.body);
            assert.equal(
              conflict.json().error.message,
              "A Connection Template changed or is being edited. Retry, or review the Agent before deploying.",
            );
          } finally {
            await editor.query("ROLLBACK");
            editor.release();
          }
        }

        // A fresh deployment freezes both current versions and their request policies together.
        const admittedOpenClaw = (
          await directRequest("POST", `${directBase}/agents/${openclawAgent.id}/deploy`, {}, 202)
        ).data;
        const storedOpenClaw = await state.read((view) =>
          view.revisions.findRevision(directNamespaceId, openclawAgent.id, admittedOpenClaw.id),
        );
        assert.ok(storedOpenClaw?.credentialDeployment);
        assert.equal(storedOpenClaw.executionAdmission.version, 8);
        assert.equal(storedOpenClaw.executionAdmission.mode, "standalone");

        assert.deepEqual(
          storedOpenClaw.credentialSources?.find(({ sourceId }) => sourceId === crmSource.id),
          {
            sourceId: crmSource.id,
            sourceType: "static",
            tokenServiceInstanceId: instanceId,
            connectionTemplate: { id: crmTemplateV1.id, version: 2 },
          },
        );
        assert.deepEqual(
          storedOpenClaw.credentialSources?.find(({ sourceId }) => sourceId === billingSource.id),
          {
            sourceId: billingSource.id,
            sourceType: "oauth2-refresh-token",
            tokenServiceInstanceId: instanceId,
            connectionTemplate: { id: billingTemplate.id, version: 2 },
          },
        );

        assert.deepEqual(
          storedOpenClaw.credentialDeployment.bindings.filter(
            ({ consumer }) => consumer.kind === "credential_source",
          ),
          [
            {
              bindingRef: `credential_source:${crmSource.id}`,
              sourceRef: {
                kind: "credential_source",
                namespaceId: directNamespaceId,
                id: crmSource.id,
              },
              consumer: { kind: "credential_source", sourceId: crmSource.id },
              projection: { environment: "CRM_API_TOKEN" },
            },
            {
              bindingRef: `credential_source:${billingSource.id}`,
              sourceRef: {
                kind: "credential_source",
                namespaceId: directNamespaceId,
                id: billingSource.id,
              },
              consumer: { kind: "credential_source", sourceId: billingSource.id },
              projection: { environment: "BILLING_API_TOKEN" },
            },
          ],
        );

        const networkAllowed = storedOpenClaw.credentialDeployment.networkAccessPolicy.allowed;
        assert.equal(
          networkAllowed.some(
            (rule) => rule.host === "api.billing.example" && rule.requestPolicy === undefined,
          ),
          false,
          "port 443 L4 addition for api.billing.example must be fully replaced",
        );
        assert.deepEqual(
          networkAllowed.filter(
            (rule) => rule.host === "api.crm.example" && rule.requestPolicy === undefined,
          ),
          [
            {
              binary: "/usr/bin/curl",
              host: "api.crm.example",
              ports: [
                { from: 80, to: 442 },
                { from: 444, to: 445 },
              ],
            },
          ],
        );
        assert.deepEqual(
          storedOpenClaw.credentialDeployment.injectionPolicies.find(
            ({ bindingRef }) => bindingRef === `credential_source:${crmSource.id}`,
          ),
          {
            bindingRef: `credential_source:${crmSource.id}`,
            allowedRequests: [
              {
                binary: ANY_EXECUTABLE,
                host: "api.crm.example",
                ports: [{ from: 443, to: 443 }],
                requestPolicy: { type: "http", method: "POST", path: "/v1/contacts" },
                presentation: { header: "authorization" },
              },
              {
                binary: ANY_EXECUTABLE,
                host: "api.crm.example",
                ports: [{ from: 443, to: 443 }],
                requestPolicy: { type: "http", method: "GET", path: "/v1/contacts/**" },
                presentation: { header: "authorization" },
              },
            ],
          },
        );
        assert.deepEqual(
          storedOpenClaw.credentialDeployment.injectionPolicies.find(
            ({ bindingRef }) => bindingRef === `credential_source:${billingSource.id}`,
          ),
          {
            bindingRef: `credential_source:${billingSource.id}`,
            allowedRequests: [
              {
                binary: ANY_EXECUTABLE,
                host: "api.billing.example",
                ports: [{ from: 443, to: 443 }],
                requestPolicy: { type: "http", method: "GET", path: "/v2/invoices/**" },
                presentation: { header: "authorization" },
              },
              {
                binary: ANY_EXECUTABLE,
                host: "api.billing.example",
                ports: [{ from: 443, to: 443 }],
                requestPolicy: { type: "http", method: "POST", path: "/v2/invoices/**" },
                presentation: { header: "authorization" },
              },
            ],
          },
        );

        // 9. Admit a Dedicated Codex draft with direct bindings and no saved network rule.
        const codexAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Direct Codex ${randomUUID()}`,
              configurationId: codexConfigurationId,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: "CRM_API_TOKEN" },
                { sourceId: billingSource.id, environment: "BILLING_API_TOKEN" },
              ],
            },
            201,
          )
        ).data;
        const admittedCodex = (
          await directRequest("POST", `${directBase}/agents/${codexAgent.id}/deploy`, {}, 202)
        ).data;
        const storedCodex = await state.read((view) =>
          view.revisions.findRevision(directNamespaceId, codexAgent.id, admittedCodex.id),
        );
        assert.equal(
          storedCodex?.credentialDeployment?.bindings.filter(
            ({ consumer }) => consumer.kind === "credential_source",
          ).length,
          2,
        );

        // 10. Strands Box whole-Agent admission (subject: "agent") into real PostgreSQL 18.6.
        const boxAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Direct Strands Box ${randomUUID()}`,
              configurationId: codexConfigurationId,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: "CRM_API_TOKEN" },
                { sourceId: billingSource.id, environment: "BILLING_API_TOKEN" },
              ],
            },
            201,
            wholeAgentApp,
          )
        ).data;
        const admittedBox = (
          await directRequest(
            "POST",
            `${directBase}/agents/${boxAgent.id}/deploy`,
            {},
            202,
            wholeAgentApp,
          )
        ).data;
        const storedBox = await state.read((view) =>
          view.revisions.findRevision(directNamespaceId, boxAgent.id, admittedBox.id),
        );
        assert.ok(storedBox?.credentialDeployment);
        assert.deepEqual(
          storedBox.credentialDeployment.injectionPolicies.find(
            ({ bindingRef }) => bindingRef === `credential_source:${crmSource.id}`,
          ),
          {
            bindingRef: `credential_source:${crmSource.id}`,
            allowedRequests: [
              {
                subject: "agent",
                host: "api.crm.example",
                ports: [{ from: 443, to: 443 }],
                requestPolicy: { type: "http", method: "POST", path: "/v1/contacts" },
                presentation: { header: "authorization" },
              },
              {
                subject: "agent",
                host: "api.crm.example",
                ports: [{ from: 443, to: 443 }],
                requestPolicy: { type: "http", method: "GET", path: "/v1/contacts/**" },
                presentation: { header: "authorization" },
              },
            ],
          },
        );
        assert.equal(
          storedBox.credentialDeployment.networkAccessPolicy.allowed.every(
            (rule) => rule.subject === "agent",
          ),
          true,
        );

        // Agent Service Principal missing credential_source:operate is denied at deploy (403)
        // when the IAM Driver does not auto-grant missing bindings on deploy.
        const selectedIam = controller.selectedDriver("iam");
        const manualGrantIam = Object.assign(
          Object.create(Object.getPrototypeOf(selectedIam)),
          selectedIam,
          { createNamespaceAccessBinding: undefined },
        );
        const manualGrantController = new OpenClawController(controller.installation, {
          state,
          ...installationControllerOptions(directRuntime.installation),
          oauthIssuer,
          credentialSourceDelivery: credentialSourceDeliveryBinding(directRuntime),
          namespaceLifecycleBindings: directRuntime.namespaceLifecycleBindings,
          backends: directRuntime.installation.backend,
          recordOperations: true,
          supportsCredentialDeployment: () => true,
        });
        manualGrantController.registerDriver(manualGrantIam);
        manualGrantController.selectDriver("iam", manualGrantIam.id);
        for (const capability of ["configuration", "secret"] as const) {
          const selected = controller.selectedDriver(capability);
          manualGrantController.registerDriver(selected);
          manualGrantController.selectDriver(capability, selected.id);
        }
        manualGrantController.registerDriver(directRuntime.computeDriver);
        manualGrantController.selectDriver("compute", directRuntime.computeDriver.id);
        installSelectedSandboxDrivers(manualGrantController, directRuntime);
        manualGrantController.registerDriver(owner);
        manualGrantController.selectDriver("token_service", owner.id);
        manualGrantController.installPluginDrivers([new OCCPluginDriver()]);
        assert.equal(
          await manualGrantController.activateTokenServiceInstance(owner.id, storeIdentity),
          instanceId,
        );
        const manualGrantApp = createApp(manualGrantController);

        const revokedSpAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Revoked SP direct ${randomUUID()}`,
              configurationId: openclawConfigurationId,
              executionMode: "dedicated",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: "CRM_API_TOKEN" },
              ],
            },
            201,
          )
        ).data;
        await directRequest(
          "PATCH",
          `${directBase}/agents/${revokedSpAgent.id}/sandbox-policy/networking/editing`,
          { enabled: true },
          200,
        );
        await directRequest(
          "PUT",
          `${directBase}/agents/${revokedSpAgent.id}/sandbox-policy/networking`,
          { expectedVersion: 1, additions: [crmGrant] },
          200,
        );
        // Grant the Agent Service Principal operate on modelSource only (not crmSource).
        await pool.query(
          `INSERT INTO occ.iam_access_bindings
             (id,namespace_id,identity_subject_id,role_id,resource_kind,resource_id)
           VALUES ($1,$2,$3,$4,'credential_source',$5)`,
          [
            `binding-${randomUUID()}`,
            directNamespaceId,
            revokedSpAgent.servicePrincipalId,
            directOperateRoleId,
            modelSource.id,
          ],
        );
        const spDeniedDeploy = await directRequest(
          "POST",
          `${directBase}/agents/${revokedSpAgent.id}/deploy`,
          {},
          403,
          manualGrantApp,
        );
        const spDenialAudit = await pool.query(
          `SELECT details->>'servicePrincipalId' AS "servicePrincipalId",
                  details->>'action' AS action,
                  details->'resource' AS resource
             FROM occ.audit_events
            WHERE namespace_id = $1
              AND resource_id = $2
              AND kind = 'authorization_denial'
              AND outcome = 'denied'
              AND details->'__occAuditMetadata'->>'requestId' = $3`,
          [directNamespaceId, revokedSpAgent.id, spDeniedDeploy.meta.requestId],
        );
        assert.deepEqual(spDenialAudit.rows, [
          {
            servicePrincipalId: revokedSpAgent.servicePrincipalId,
            action: "operate",
            resource: {
              kind: "credential_source",
              namespaceId: directNamespaceId,
              id: crmSource.id,
            },
          },
        ]);
        // Once the Agent Service Principal holds operate on crmSource too, deploy succeeds.
        await pool.query(
          `INSERT INTO occ.iam_access_bindings
             (id,namespace_id,identity_subject_id,role_id,resource_kind,resource_id)
           VALUES ($1,$2,$3,$4,'credential_source',$5)`,
          [
            `binding-${randomUUID()}`,
            directNamespaceId,
            revokedSpAgent.servicePrincipalId,
            directOperateRoleId,
            crmSource.id,
          ],
        );
        await directRequest(
          "POST",
          `${directBase}/agents/${revokedSpAgent.id}/deploy`,
          {},
          202,
          manualGrantApp,
        );

        const draftWithGrant = async (
          label: string,
          sourceId: string,
          environment: string,
          grant?: object,
        ) => {
          const agent = (
            await directRequest(
              "POST",
              `${directBase}/agents`,
              {
                name: `${label} ${randomUUID()}`,
                configurationId: openclawConfigurationId,
                executionMode: "dedicated",
                harnessAuth: { method: "credential_source", sourceId: modelSource.id },
                credentialSources: [{ sourceId: modelSource.id }, { sourceId, environment }],
              },
              201,
            )
          ).data;
          if (grant) {
            const agentPath = `${directBase}/agents/${agent.id}`;
            await directRequest(
              "PATCH",
              `${agentPath}/sandbox-policy/networking/editing`,
              { enabled: true },
              200,
            );
            await directRequest(
              "PUT",
              `${agentPath}/sandbox-policy/networking`,
              { expectedVersion: 1, additions: [grant] },
              200,
            );
          }
          return agent;
        };

        // A direct binding that replaces port 443 of the model's own grant keeps the model route.
        const filesTemplate = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "Files API on the model host",
              mode: "static",
              destinations: [
                { method: "GET", host: "api.openai.com", port: 443, path: "/v1/files/**" },
              ],
            },
            201,
          )
        ).data;
        const filesSource = await createDirectStaticSource("Files Direct Source", {
          connectionTemplateId: filesTemplate.id,
        });
        const sharedGrantAgent = await draftWithGrant(
          "Shared model grant",
          filesSource.id,
          "FILES_API_TOKEN",
          directInstallation.sandboxNetworkPolicyCeiling[0]!,
        );
        const sharedGrantRevision = (
          await directRequest("POST", `${directBase}/agents/${sharedGrantAgent.id}/deploy`, {}, 202)
        ).data;
        const storedSharedGrant = await state.read((view) =>
          view.revisions.findRevision(
            directNamespaceId,
            sharedGrantAgent.id,
            sharedGrantRevision.id,
          ),
        );
        const sharedGrantPolicy = storedSharedGrant?.credentialDeployment;
        assert.ok(sharedGrantPolicy);
        const modelRequests = sharedGrantPolicy.injectionPolicies.find(
          ({ bindingRef }) => bindingRef === "model",
        )?.allowedRequests;
        assert.ok(modelRequests && modelRequests.length > 0);
        assert.ok(modelRequests.every(({ binary }) => binary === ANY_EXECUTABLE));
        assert.equal(
          sharedGrantPolicy.networkAccessPolicy.allowed.some(
            (request) =>
              request.binary === "/usr/local/bin/node" &&
              request.host === "api.openai.com" &&
              request.requestPolicy === undefined &&
              request.ports.some(({ from, to }) => from <= 443 && to >= 443),
          ),
          false,
        );
        for (const request of modelRequests) {
          assert.ok(
            sharedGrantPolicy.networkAccessPolicy.allowed.some((allowed) =>
              isDeepStrictEqual(allowed, injectionRequestMatch(request)),
            ),
            JSON.stringify(request),
          );
        }

        // An OAuth Template whose issuer moved needs a new consent before a direct deploy.
        const ledgerSettings = (origin: string) => ({
          mode: "manual",
          issuer: origin,
          authorizationUrl: `${origin}/authorize`,
          tokenUrl: `${origin}/token`,
          scopes: ["ledger:read"],
          authorizationParameters: {},
          destinations: [
            { host: "api.billing.example", port: 443, path: "/v3/ledger/**", methods: ["GET"] },
          ],
        });
        const ledgerTemplate = (
          await directRequest(
            "POST",
            "/connection-templates",
            {
              namespaceId: directNamespaceId,
              displayName: "Ledger Manual OAuth API",
              ...ledgerSettings(issuer),
            },
            201,
          )
        ).data;
        const ledgerSource = await owner.createSource(
          {
            type: "oauth2-refresh-token",
            namespaceId: directNamespaceId,
            name: "Ledger OAuth Direct Source",
            connectionTemplateId: ledgerTemplate.id,
            credentialClientId: oauthClient.id,
            consent: {
              kind: "connection_template",
              version: ledgerTemplate.current.version,
              ownerPrincipalId: principal.id,
            },
            grant: {
              accessToken: randomUUID(),
              refreshToken: randomUUID(),
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              requestedScopes: ["ledger:read"],
              grantedScopes: ["ledger:read"],
            },
          },
          AbortSignal.timeout(5_000),
        );
        const ledgerAgent = await draftWithGrant(
          "Moved issuer",
          ledgerSource.id,
          "LEDGER_API_TOKEN",
        );
        await directRequest(
          "PATCH",
          `/connection-templates/${ledgerTemplate.id}`,
          ledgerSettings(movedIssuer),
          200,
        );
        const movedIssuerRefused = await directRequest(
          "POST",
          `${directBase}/agents/${ledgerAgent.id}/deploy`,
          {},
          409,
        );
        assert.equal(
          movedIssuerRefused.error.message,
          "Reconnect the direct Source after its Connection Template mode, issuer, or token endpoint changes.",
        );

        // A direct Source that stops being ready after the draft was saved is refused at deploy.
        const leavingSource = await createDirectStaticSource("Leaving Direct Source", {
          connectionTemplateId: crmTemplateV1.id,
        });
        const leavingAgent = await draftWithGrant(
          "Source leaving",
          leavingSource.id,
          "CRM_API_TOKEN",
        );
        await pool.query("UPDATE occ.credential_sources SET state='deleting' WHERE id=$1", [
          leavingSource.id,
        ]);
        const leavingRefused = await directRequest(
          "POST",
          `${directBase}/agents/${leavingAgent.id}/deploy`,
          {},
          404,
        );
        assert.equal(leavingRefused.error.code, "NOT_FOUND");

        // 11. Embedded OpenClaw on OpenShell (400) & No-Sandbox Kubernetes (409) fail closed.
        const embeddedAgent = (
          await directRequest(
            "POST",
            `${directBase}/agents`,
            {
              name: `Direct Embedded ${randomUUID()}`,
              configurationId: openclawConfigurationId,
              executionMode: "embedded",
              harnessAuth: { method: "credential_source", sourceId: modelSource.id },
              credentialSources: [
                { sourceId: modelSource.id },
                { sourceId: crmSource.id, environment: "CRM_API_TOKEN" },
              ],
            },
            201,
            app,
          )
        ).data;
        const embeddedSandboxRefused = await directRequest(
          "POST",
          `${directBase}/agents/${embeddedAgent.id}/deploy`,
          {},
          400,
          admissionApp,
        );
        assert.match(embeddedSandboxRefused.error.message, /only dedicated Harness execution/i);
        const embeddedNoSandboxRefused = await directRequest(
          "POST",
          `${directBase}/agents/${embeddedAgent.id}/deploy`,
          {},
          409,
          app,
        );
        assert.match(embeddedNoSandboxRefused.error.message, /Sandbox/i);
        const noSandboxRefused = await directRequest(
          "POST",
          `${directBase}/agents/${openclawAgent.id}/deploy`,
          {},
          409,
          app,
        );
        assert.match(noSandboxRefused.error.message, /Sandbox/i);

        // 12. AC-2 production OpenShell bindSourceRevisionResolver live IAM, consent, and withdrawal
        // checks against real PostgreSQL 18.6 for direct OAuth and static Credential Sources.
        const openShellController = new OpenClawController(controller.installation, {
          state,
          ...installationControllerOptions(directRuntime.installation),
          oauthIssuer,
          credentialSourceDelivery: credentialSourceDeliveryBinding(directRuntime),
          namespaceLifecycleBindings: directRuntime.namespaceLifecycleBindings,
          backends: directRuntime.installation.backend,
          recordOperations: true,
        });
        for (const capability of ["iam", "configuration", "secret"] as const) {
          const selected = controller.selectedDriver(capability);
          openShellController.registerDriver(selected);
          openShellController.selectDriver(capability, selected.id);
        }
        openShellController.registerDriver(directRuntime.computeDriver);
        openShellController.selectDriver("compute", directRuntime.computeDriver.id);
        installSelectedSandboxDrivers(openShellController, directRuntime);
        openShellController.installPluginDrivers([new OCCPluginDriver()]);
        const deliveryLogs: unknown[] = [];
        await installTokenServiceDriver(openShellController, withCustody(directRuntime), state, {
          logger: createOccLogger({
            component: "direct-source-delivery-test",
            destination: jsonLineDestination(deliveryLogs),
          }),
        });
        const openShellProxy = openShellController.selectedDriver("credential_proxy");
        const sourceRevisionResolver = Reflect.get(
          openShellProxy as object,
          "sourceRevisionResolver",
        ) as
          | ((
              sourceRef: { kind: "credential_source"; namespaceId: string; id: string },
              agentId: string,
              revisionId: string,
              signal: AbortSignal,
            ) => Promise<{ revision: AgentRevision; activeBindingRefs: ReadonlySet<string> }>)
          | undefined;
        assert.equal(typeof sourceRevisionResolver, "function");

        const target = {
          installationId: controller.installation.id,
          namespaceId: directNamespaceId,
          agentId: storedOpenClaw.agentId,
          revisionId: storedOpenClaw.id,
        };
        const checkRender = (selection: typeof target, status: number) => {
          const child = spawnSync(
            process.execPath,
            [
              join(import.meta.dirname, "../../scripts/check-openshell-return-policy.ts"),
              "--installation-id",
              selection.installationId,
              "--namespace-id",
              selection.namespaceId,
              "--agent-id",
              selection.agentId,
              "--revision-id",
              selection.revisionId,
            ],
            {
              encoding: "utf8",
              env: { ...process.env, OCC_DATABASE_URL: databaseUrl, OCC_DATABASE_AUTH: "password" },
              timeout: 30000,
            },
          );
          assert.ifError(child.error);
          assert.equal(child.status, status, child.stdout);
          return JSON.parse(child.stdout) as unknown;
        };
        const check = "openshell-saved-policy-render";
        // The exact retained row is readable, but it is not yet the active selection.
        assert.deepEqual(checkRender(target, 1), {
          check,
          result: "inconclusive",
          reason: "agent-or-active-revision-mismatch",
        });
        await pool.query(
          `UPDATE occ.agents
             SET active_revision_id = $1, desired_runtime_state = 'running'
           WHERE namespace_id = $2 AND id = $3`,
          [admittedOpenClaw.id, directNamespaceId, openclawAgent.id],
        );
        assert.deepEqual(checkRender(target, 0), {
          check,
          result: "rendered",
          target,
          modes: { occ: "rendered", openshell: "rendered" },
        });
        assert.deepEqual(checkRender({ ...target, installationId: randomUUID() }, 1), {
          check,
          result: "inconclusive",
          reason: "installation-mismatch",
        });

        // Simulate a retained revision from a different release. Its routes compile
        // on their own, but its saved defaults already allow the direct destination.
        const snapshot = storedOpenClaw.sandboxPolicy;
        assert.ok(snapshot);
        const overlapping = { ...target, revisionId: `rev_${randomUUID()}` };
        await state.transact(async (unit) => {
          const previous = await unit.revisions.listRevisions(
            directNamespaceId,
            storedOpenClaw.agentId,
          );
          await unit.revisions.createRevision({
            ...storedOpenClaw,
            id: overlapping.revisionId,
            revision: Math.max(...previous.map((row) => row.revision)) + 1,
            sandboxPolicy: {
              ...snapshot,
              defaults: {
                ...snapshot.defaults,
                overlap: { name: "overlap", endpoints: [{ host: crmGrant.host, ports: [443] }] },
              },
            },
          });
          const active = await unit.agents.compareAndSetActiveRevision(
            directNamespaceId,
            target.agentId,
            target.revisionId,
            overlapping.revisionId,
          );
          assert.equal(active?.activeRevisionId, overlapping.revisionId);
        });
        try {
          assert.deepEqual(checkRender(overlapping, 1), {
            check,
            result: "rejected",
            target: overlapping,
            modes: { occ: "render-rejected", openshell: "render-rejected" },
          });
        } finally {
          await state.transact((unit) =>
            unit.agents.compareAndSetActiveRevision(
              directNamespaceId,
              target.agentId,
              overlapping.revisionId,
              target.revisionId,
            ),
          );
        }

        // The whole-Agent fixture above overrides admission on the OpenShell pair.
        // Its saved row decodes, but the executable-scoped OpenShell compiler rejects it.
        const unsupported = { ...target, agentId: storedBox.agentId, revisionId: storedBox.id };
        const selected = await state.transact((unit) =>
          unit.agents.compareAndSetActiveRevision(
            directNamespaceId,
            storedBox.agentId,
            undefined,
            storedBox.id,
          ),
        );
        assert.equal(selected?.activeRevisionId, storedBox.id);
        try {
          assert.deepEqual(checkRender(unsupported, 1), {
            check,
            result: "rejected",
            target: unsupported,
            modes: { occ: "compile-rejected", openshell: "compile-rejected" },
          });
        } finally {
          await state.transact((unit) =>
            unit.agents.compareAndClearActiveRevision(
              directNamespaceId,
              storedBox.agentId,
              storedBox.id,
            ),
          );
        }

        const billingSourceRef = {
          kind: "credential_source" as const,
          namespaceId: directNamespaceId,
          id: billingSource.id,
        };
        const crmSourceRef = {
          kind: "credential_source" as const,
          namespaceId: directNamespaceId,
          id: crmSource.id,
        };
        const resolvedOAuth = await sourceRevisionResolver!(
          billingSourceRef,
          openclawAgent.id,
          admittedOpenClaw.id,
          sub.signal,
        );
        assert.equal(resolvedOAuth.revision.id, admittedOpenClaw.id);
        assert.equal(
          resolvedOAuth.activeBindingRefs.has(`credential_source:${billingSource.id}`),
          true,
        );
        const resolvedStatic = await sourceRevisionResolver!(
          crmSourceRef,
          openclawAgent.id,
          admittedOpenClaw.id,
          sub.signal,
        );
        assert.equal(
          resolvedStatic.activeBindingRefs.has(`credential_source:${crmSource.id}`),
          true,
        );

        // Revoking Agent servicePrincipalId credential_source:operate immediately refuses renewal.
        const openShellIam = openShellController.selectedDriver("iam");
        // A bound copy would leak the original session into subsequent IAM calls.
        const originalDescriptor = Object.getOwnPropertyDescriptor(openShellIam, "authorize");
        await withRevokedSourceAccess(
          openShellIam,
          storedOpenClaw.servicePrincipalId,
          billingSourceRef,
          async () => {
            await assert.rejects(
              sourceRevisionResolver!(
                billingSourceRef,
                openclawAgent.id,
                admittedOpenClaw.id,
                sub.signal,
              ),
              DependencyUnavailableError,
            );
          },
        );
        assert.deepEqual(
          Object.getOwnPropertyDescriptor(openShellIam, "authorize"),
          originalDescriptor,
        );

        // Two Agents share both direct Sources. A push authorizes only the pushed Source, so the
        // OpenClaw Agent losing operate on the static Source leaves OAuth delivery to both Agents
        // intact; a push of the static Source itself is refused and the log names that Agent.
        const codexBefore = await pool.query<{
          active_revision_id: string | null;
          desired_runtime_state: string;
        }>(
          "SELECT active_revision_id, desired_runtime_state FROM occ.agents WHERE namespace_id = $1 AND id = $2",
          [directNamespaceId, codexAgent.id],
        );
        await pool.query(
          `UPDATE occ.agents
             SET active_revision_id = $1, desired_runtime_state = 'running'
           WHERE namespace_id = $2 AND id = $3`,
          [admittedCodex.id, directNamespaceId, codexAgent.id],
        );
        await withRevokedSourceAccess(
          openShellIam,
          storedOpenClaw.servicePrincipalId,
          crmSourceRef,
          async () => {
            for (const [agentId, revisionId] of [
              [openclawAgent.id, admittedOpenClaw.id],
              [codexAgent.id, admittedCodex.id],
            ] as const) {
              const peer = await sourceRevisionResolver!(
                billingSourceRef,
                agentId,
                revisionId,
                sub.signal,
              );
              assert.equal(
                peer.activeBindingRefs.has(`credential_source:${billingSource.id}`),
                true,
              );
            }
            const codexStatic = await sourceRevisionResolver!(
              crmSourceRef,
              codexAgent.id,
              admittedCodex.id,
              sub.signal,
            );
            assert.equal(codexStatic.revision.id, admittedCodex.id);
            const logsBefore = deliveryLogs.length;
            await assert.rejects(
              sourceRevisionResolver!(
                crmSourceRef,
                openclawAgent.id,
                admittedOpenClaw.id,
                sub.signal,
              ),
              DependencyUnavailableError,
            );
            assert.deepEqual(
              (deliveryLogs.slice(logsBefore) as Record<string, unknown>[]).map(
                ({ event, agentId, revisionId, reason }) => ({
                  event,
                  agentId,
                  revisionId,
                  reason,
                }),
              ),
              [
                {
                  event: "credential-source.delivery-recipient-warning",
                  agentId: openclawAgent.id,
                  revisionId: admittedOpenClaw.id,
                  reason: "iam_authorization_denied",
                },
              ],
            );
          },
        );
        await pool.query(
          `UPDATE occ.agents
             SET active_revision_id = $1, desired_runtime_state = $2
           WHERE namespace_id = $3 AND id = $4`,
          [
            codexBefore.rows[0]!.active_revision_id,
            codexBefore.rows[0]!.desired_runtime_state,
            directNamespaceId,
            codexAgent.id,
          ],
        );

        // Recording a pending withdrawal on the direct OAuth Source refuses OAuth renewal
        // while keeping the unwithdrawn static direct Source active.
        await pool.query(
          `INSERT INTO occ.credential_withdrawals
             (namespace_id, agent_id, revision_id, credential_source_id, state, requested_by, requested_at)
           VALUES ($1, $2, $3, $4, 'pending', $5, now())`,
          [
            directNamespaceId,
            openclawAgent.id,
            admittedOpenClaw.id,
            billingSource.id,
            principal.id,
          ],
        );
        await assert.rejects(
          sourceRevisionResolver!(
            billingSourceRef,
            openclawAgent.id,
            admittedOpenClaw.id,
            sub.signal,
          ),
          DependencyUnavailableError,
        );
        const stillActiveStatic = await sourceRevisionResolver!(
          crmSourceRef,
          openclawAgent.id,
          admittedOpenClaw.id,
          sub.signal,
        );
        assert.equal(
          stillActiveStatic.activeBindingRefs.has(`credential_source:${billingSource.id}`),
          false,
        );
        assert.equal(
          stillActiveStatic.activeBindingRefs.has(`credential_source:${crmSource.id}`),
          true,
        );

        await sub.test(
          "model and direct Templates fence independent edits on one Agent",
          async () => {
            const modelDestination = {
              method: "POST",
              host: "llm.example.test",
              port: 8443,
              path: "/v1/responses",
            };
            const modelTemplate = (
              await directRequest(
                "POST",
                "/connection-templates",
                {
                  namespaceId: directNamespaceId,
                  displayName: "Mixed Codex model",
                  mode: "static",
                  destinations: [{ ...modelDestination, path: "/v1/**" }],
                },
                201,
              )
            ).data;
            const mixedModel = await createDirectStaticSource("Mixed Codex model key", {
              connectionTemplateId: modelTemplate.id,
            });
            // The model is intentionally not first in the saved list. Its role comes
            // from harnessAuth, and the 443-only restriction applies solely to direct APIs.
            const agentPath = `${directBase}/agents/${codexAgent.id}`;
            await directRequest(
              "PATCH",
              agentPath,
              {
                configurationId: codexConfigurationId,
                harnessAuth: { method: "credential_source", sourceId: mixedModel.id },
                credentialSources: [
                  { sourceId: crmSource.id, environment: "CRM_API_TOKEN" },
                  { sourceId: mixedModel.id },
                  { sourceId: billingSource.id, environment: "BILLING_API_TOKEN" },
                ],
              },
              200,
            );
            const body = {
              harnessOverrides: {
                modelProvider: {
                  protocol: "openai-responses",
                  baseUrl: "https://llm.example.test:8443/v1",
                },
              },
            };

            // Both edits retain a usable route. A 409 must result from version drift,
            // not an invalid endpoint or a missing network grant.
            const crmDestination = {
              method: "GET",
              host: "api.crm.example",
              port: 443,
              path: "/v1/contacts/current",
            };
            for (const [template, destination, version] of [
              [modelTemplate, modelDestination, 2],
              [crmTemplateV1, crmDestination, 3],
            ] as const) {
              await expectTemplateRace(codexAgent, mixedModel.id, body, async () => {
                const updated = await directRequest(
                  "PATCH",
                  `/connection-templates/${template.id}`,
                  { mode: "static", destinations: [destination] },
                  200,
                );
                assert.equal(updated.data.current.version, version);
              });
            }

            // Qualify the final mixed policy with the selected OpenShell Sandbox and Proxy.
            const admitted = await directRequest(
              "POST",
              `${agentPath}/deploy`,
              body,
              202,
              defaultOpenShellApp,
            );
            const saved = await state.read((view) =>
              view.revisions.findRevision(directNamespaceId, codexAgent.id, admitted.data.id),
            );
            assert.ok(saved?.credentialDeployment);
            assert.deepEqual(
              saved.credentialSources?.map(({ sourceId, connectionTemplate }) => ({
                sourceId,
                connectionTemplate,
              })),
              [
                {
                  sourceId: crmSource.id,
                  connectionTemplate: { id: crmTemplateV1.id, version: 3 },
                },
                {
                  sourceId: mixedModel.id,
                  connectionTemplate: { id: modelTemplate.id, version: 2 },
                },
                {
                  sourceId: billingSource.id,
                  connectionTemplate: { id: billingTemplate.id, version: 2 },
                },
              ],
            );
            const directRef = `credential_source:${crmSource.id}`;
            const billingRef = `credential_source:${billingSource.id}`;
            assert.deepEqual(
              saved.credentialDeployment.bindings.filter(
                ({ bindingRef }) => bindingRef !== billingRef,
              ),
              [
                {
                  bindingRef: "model",
                  sourceRef: {
                    kind: "credential_source",
                    namespaceId: directNamespaceId,
                    id: mixedModel.id,
                  },
                  consumer: { kind: "model", providerId: "codex" },
                  projection: { environment: "OPENAI_API_KEY" },
                },
                {
                  bindingRef: directRef,
                  sourceRef: {
                    kind: "credential_source",
                    namespaceId: directNamespaceId,
                    id: crmSource.id,
                  },
                  consumer: { kind: "credential_source", sourceId: crmSource.id },
                  projection: { environment: "CRM_API_TOKEN" },
                },
              ],
            );
            const modelRoute = {
              binary: ANY_EXECUTABLE,
              host: "llm.example.test",
              ports: [{ from: 8443, to: 8443 }],
              requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
            };
            const crmRoute = {
              binary: ANY_EXECUTABLE,
              host: "api.crm.example",
              ports: [{ from: 443, to: 443 }],
              requestPolicy: { type: "http", method: "GET", path: "/v1/contacts/current" },
            };
            assert.deepEqual(
              saved.credentialDeployment.injectionPolicies.filter(
                ({ bindingRef }) => bindingRef !== billingRef,
              ),
              [
                {
                  bindingRef: "model",
                  allowedRequests: [{ ...modelRoute, presentation: { header: "authorization" } }],
                },
                {
                  bindingRef: directRef,
                  allowedRequests: [{ ...crmRoute, presentation: { header: "authorization" } }],
                },
              ],
            );
            // Neither host keeps raw access on the port of its HTTP route.
            assert.deepEqual(
              saved.credentialDeployment.networkAccessPolicy.allowed.filter(
                ({ host, ports }) =>
                  host === modelRoute.host ||
                  (host === crmRoute.host &&
                    ports.some(({ from, to }) => from <= 443 && to >= 443)),
              ),
              [modelRoute, crmRoute],
            );

            const contacts = { ...crmDestination, path: "/v1/contacts/**" };
            const head = { ...crmDestination, method: "HEAD" };
            const editCrm = (destinations: (typeof crmDestination)[]) =>
              directRequest(
                "PATCH",
                `/connection-templates/${crmTemplateV1.id}`,
                { mode: "static", destinations },
                200,
              );
            // The subtree denies both a narrower HEAD and a HEAD at the subtree base.
            for (const destinations of [
              [contacts, head],
              [{ ...head, path: "/v1/contacts" }, contacts],
            ]) {
              await editCrm(destinations);
              const before = await deploymentEffects(crmSource.id, codexAgent, directNamespaceId);
              const shadowed = await directRequest(
                "POST",
                `${agentPath}/deploy`,
                body,
                409,
                defaultOpenShellApp,
              );
              assert.match(shadowed.error.message, /cannot enforce the credential source policy/);
              assert.deepEqual(
                await deploymentEffects(crmSource.id, codexAgent, directNamespaceId),
                before,
              );
            }

            // An inherited HEAD covers the whole contacts subtree. The separate GET-only
            // subtree keeps its deny without blocking the disjoint HEAD grant.
            await editCrm([
              head,
              contacts,
              { ...head, path: "/v1/**" },
              { ...crmDestination, path: "/v2/**" },
              { ...head, path: "/v3/status" },
            ]);
            await directRequest("POST", `${agentPath}/deploy`, body, 202, defaultOpenShellApp);
          },
        );
      },
    );

    await t.test("static model Connection Templates", async (t) => {
      const retirementClients = Reflect.get(compute, "apiClients");
      assert.ok(Reflect.set(compute, "apiClients", admissionClients));
      t.after(() => {
        assert.ok(Reflect.set(compute, "apiClients", retirementClients));
      });

      const post = (host: string, port: number, path: string) => ({
        method: "POST",
        host,
        port,
        path,
      });
      const createTemplate = (
        displayName: string,
        namespaceId: string | undefined,
        destinations: ReturnType<typeof post>[],
      ) =>
        request(
          "POST",
          "/connection-templates",
          { displayName, namespaceId, mode: "static", destinations },
          201,
        );
      const responses = (
        baseUrl: string,
        options: { supportsStandaloneWebSearch?: boolean } = {},
      ) => ({
        harnessOverrides: { modelProvider: { protocol: "openai-responses", baseUrl, ...options } },
      });
      const deploy = async (agentId: string, body: object = {}) => {
        const deployed = await request("POST", `${base}/agents/${agentId}/deploy`, body, 202);
        const revision = await state.read((view) =>
          view.revisions.findRevision(namespaceId, agentId, deployed.id),
        );
        assert.ok(revision?.credentialDeployment);
        return revision;
      };
      const routeRefusal =
        "The selected model route is not approved by the Harness credential source's Connection Template.";
      const assertRefused = async (agentId: string, body: object, message = routeRefusal) => {
        const refused = remember(
          await inject("POST", `${base}/agents/${agentId}/deploy`, body, nativeApp),
        );
        assert.equal(refused.statusCode, 409, refused.body);
        assert.equal(refused.json().error.message, message);
      };
      const sourceSnapshot = (sourceId: string, templateId: string, version: number) => ({
        sourceId,
        tokenServiceInstanceId: instanceId,
        sourceType: "static",
        connectionTemplate: { id: templateId, version },
      });
      const modelBinding = (sourceId: string, providerId: string) => ({
        bindingRef: "model",
        sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
        consumer: { kind: "model", providerId },
        projection: { environment: "OPENAI_API_KEY" },
      });
      const modelRequest = (binary: string, host: string, port: number, path: string) => ({
        binary,
        host,
        ports: [{ from: port, to: port }],
        requestPolicy: { type: "http", method: "POST", path },
      });

      const codexRoute = responses("https://llm.example.test:8443/v1");
      const createTemplateCodex = async (name: string) => {
        const template = await createTemplate(name, namespaceId, [
          post("llm.example.test", 8443, "/v1/**"),
          // The Template approves this host, but the Installation ceiling excludes it.
          post("unceilinged.example.test", 8443, "/v1/responses"),
        ]);
        const source = await createStaticSource(`${name} key`, {
          connectionTemplateId: template.id,
        });
        const config = await request(
          "POST",
          `${base}/configurations`,
          { kind: "agent", values: createHarnessConfiguration("codex", "custom-model") },
          201,
        );
        const agent = await createDedicatedAgent(`${name} ${randomUUID()}`, {
          configurationId: config.id,
          sourceId: source.id,
        });
        return { template, source, config, agent };
      };

      await t.test(
        "Codex narrows a wildcard to the inference route and enforces the Template, not the ceiling",
        async (codex) => {
          const { template, source, config, agent } = await createTemplateCodex("Custom Codex");
          assert.equal(source.connectionTemplateId, template.id);
          assert.deepEqual(source.config, {});

          await codex.test("a delivery owner swap during the final Template read", async (race) => {
            const agentGrant: StockBoxGrant = {
              profile: "openai-responses",
              agentId: agent.id,
              sourceId: source.id,
            };
            const config = stockBoxInstallation({ agentGrants: [agentGrant] });
            const other = await loadInstallationFile(race, config);
            const capability = "credential_proxy";
            const replacement = other?.credentialDeliveryRegistration?.require(capability);
            assert.ok(replacement);
            nativeController.registerDriver(replacement);
            race.after(() => {
              nativeController.selectDriver(capability, proxy.id);
            });
            const before = await deploymentEffects(source.id, agent);
            assert.deepEqual(before, { ...noDeploymentEffects, roles: before.roles });

            // Only this Agent's candidate can schedule a swap at the next await, the Template read.
            const selected = runtime.computeDriver;
            assert.ok(selected instanceof KubernetesComputeDriver);
            const admit = selected.admitRevision.bind(selected);
            let swapFailure: unknown;
            const hook = race.mock.method(selected, "admitRevision", (draft: AgentRevision) => {
              const result = admit(draft);
              assert.equal(draft.agentId, agent.id);
              assert.deepEqual(draft.credentialSources, [
                sourceSnapshot(source.id, template.id, 1),
              ]);
              queueMicrotask(() => {
                try {
                  nativeController.selectDriver(capability, replacement.id);
                } catch (error) {
                  swapFailure = error;
                }
              });
              return result;
            });
            // Check the admission failure itself, since HTTP can mask internal dependency errors.
            const attempt = race.mock.method(nativeController, "deployAgentWithAuthorization");
            const refused = remember(
              await inject("POST", `${base}/agents/${agent.id}/deploy`, codexRoute, nativeApp),
            );
            assert.ifError(swapFailure);
            assert.equal(hook.mock.callCount(), 1);
            assert.equal(nativeController.selectedDriver(capability), replacement);
            assert.equal(refused.statusCode, 503, refused.body);
            assert.equal(refused.json().error.code, "DEPENDENCY_UNAVAILABLE");
            assert.equal(attempt.mock.callCount(), 1);
            const [called] = attempt.mock.calls;
            assert.ok(called?.result);
            await assert.rejects(called.result, {
              name: DependencyUnavailableError.name,
              message: "The staged credential enforcing Drivers changed during admission.",
            });
            assert.deepEqual(await deploymentEffects(source.id, agent), before);
          });

          // The same app admits the same request once the original delivery pair is restored.
          assert.equal(nativeController.selectedDriver("credential_proxy"), proxy);
          const revision = await deploy(agent.id, codexRoute);
          assert.equal((await deploymentEffects(source.id, agent)).work, 1);
          assert.deepEqual(revision.harness.configuration, {
            modelProvider: {
              protocol: "openai-responses",
              baseUrl: "https://llm.example.test:8443/v1",
              supportsStandaloneWebSearch: false,
            },
          });
          assert.deepEqual(revision.credentialSources, [sourceSnapshot(source.id, template.id, 1)]);
          assert.deepEqual(revision.credentialDeployment?.bindings, [
            modelBinding(source.id, "codex"),
          ]);
          const route = modelRequest(ANY_EXECUTABLE, "llm.example.test", 8443, "/v1/responses");
          assert.deepEqual(revision.credentialDeployment?.injectionPolicies, [
            {
              bindingRef: "model",
              allowedRequests: [{ ...route, presentation: { header: "authorization" } }],
            },
          ]);
          assert.deepEqual(revision.credentialDeployment?.networkAccessPolicy.allowed, [route]);

          await assertRefused(agent.id, responses("https://other.example.test:8443/v1"));
          await assertRefused(agent.id, responses("https://llm.example.test:9443/v1"));
          await assertRefused(
            agent.id,
            responses("https://llm.example.test:8443/v1", { supportsStandaloneWebSearch: true }),
          );
          // The Template approves the model route; the Installation ceiling does not gate it.
          const unceilinged = await deploy(
            agent.id,
            responses("https://unceilinged.example.test:8443/v1"),
          );
          const unceilingedRoute = modelRequest(
            ANY_EXECUTABLE,
            "unceilinged.example.test",
            8443,
            "/v1/responses",
          );
          assert.deepEqual(unceilinged.credentialDeployment?.networkAccessPolicy.allowed, [
            unceilingedRoute,
          ]);

          // A private Template host (a cluster-local Service) is rendered for every process too.
          const privateHost = "model.tenant.svc.cluster.local";
          const privateTemplate = await createTemplate("Private Codex", namespaceId, [
            post(privateHost, 443, "/v1/responses"),
          ]);
          const privateSource = await createStaticSource("Private Codex key", {
            connectionTemplateId: privateTemplate.id,
          });
          const privateAgent = await createDedicatedAgent(`Private Codex ${randomUUID()}`, {
            configurationId: config.id,
            sourceId: privateSource.id,
          });
          const privateRevision = await deploy(
            privateAgent.id,
            responses(`https://${privateHost}/v1`),
          );
          const privateRoute = modelRequest(ANY_EXECUTABLE, privateHost, 443, "/v1/responses");
          assert.deepEqual(privateRevision.credentialDeployment?.injectionPolicies, [
            {
              bindingRef: "model",
              allowedRequests: [{ ...privateRoute, presentation: { header: "authorization" } }],
            },
          ]);
          assert.deepEqual(privateRevision.credentialDeployment?.networkAccessPolicy.allowed, [
            privateRoute,
          ]);
        },
      );

      await t.test(
        "a Template edit fences concurrent deploys and stale revision writes, then admits the new route",
        async () => {
          const { template, source, config, agent } = await createTemplateCodex("Edited Codex");
          const revision = await deploy(agent.id, codexRoute);
          const racingAgent = await createDedicatedAgent(`Concurrent Codex ${randomUUID()}`, {
            configurationId: config.id,
            sourceId: source.id,
          });
          const beforeRace = await deploymentEffects(source.id, racingAgent);
          assert.equal(beforeRace.bindings, 0);
          const templateConflict =
            "The model Connection Template changed or is being edited. Review the current Template before deploying.";

          // Hold the editor's session row so the real PATCH pauses after updating the
          // Template but before commit. Deploy from the original, unblocked session.
          assert.equal(principal.kind, "principal");
          const sessions = await pool.query<{ id: string }>(
            "SELECT id FROM occ.session WHERE user_id=$1",
            [principal.subject],
          );
          const editor = await signInToControllerApp(nativeApp, adminAccount);
          const blocker = await pool.connect();
          let edit;
          let deployment;
          try {
            await blocker.query("BEGIN");
            const held = await blocker.query(
              "SELECT pg_backend_pid() AS pid FROM occ.session WHERE user_id=$2 AND NOT (id = ANY($1::text[])) FOR UPDATE",
              [sessions.rows.map(({ id }) => id), principal.subject],
            );
            assert.equal(held.rowCount, 1);
            edit = nativeApp.inject({
              method: "PATCH",
              url: `/connection-templates/${template.id}`,
              headers: { host: new URL(editor.origin).host, ...authenticatedHeaders(editor) },
              payload: {
                mode: "static",
                destinations: [post("llm-v2.example.test", 8443, "/v1/responses")],
              },
            });
            await waitForLockWaiter(pool, held.rows[0].pid, "Template PATCH at its session check", {
              queryLike: "%UPDATE occ.session%",
            });
            deployment = assertRefused(racingAgent.id, codexRoute, templateConflict);
            await within(deployment, "deployment must not wait on the editing transaction");
          } finally {
            await blocker.query("ROLLBACK");
            blocker.release();
            await Promise.allSettled([edit, deployment]);
          }
          const updated = remember(await edit);
          assert.equal(updated.statusCode, 200, updated.body);
          assert.equal(updated.json().data.current.version, 2);
          assert.deepEqual(await deploymentEffects(source.id, racingAgent), beforeRace);

          // After commit no conflicting lock remains. Persistence must still reject
          // the old version, including a writer that omits the Template snapshot.
          const persist = (overrides: Pick<AgentRevision, "credentialSources"> = {}) =>
            state.transact((unit) =>
              unit.revisions.createRevision({
                ...revision,
                id: `rev_${randomUUID()}`,
                revision: revision.revision + 1,
                ...overrides,
              }),
            );
          await assert.rejects(persist(), {
            name: ResourceStateConflictError.name,
            message: templateConflict,
          });
          await assert.rejects(
            persist({
              credentialSources: [
                { sourceId: source.id, tokenServiceInstanceId: instanceId, sourceType: "static" },
              ],
            }),
            {
              name: ScopeViolationError.name,
              message: "The AgentRevision is missing the model Connection Template snapshot.",
            },
          );
          await assertRefused(agent.id, codexRoute);
          const next = await deploy(agent.id, responses("https://llm-v2.example.test:8443/v1"));
          assert.deepEqual(next.credentialSources, [sourceSnapshot(source.id, template.id, 2)]);
          assert.deepEqual(next.credentialDeployment?.injectionPolicies, [
            {
              bindingRef: "model",
              allowedRequests: [
                {
                  ...modelRequest(ANY_EXECUTABLE, "llm-v2.example.test", 8443, "/v1/responses"),
                  presentation: { header: "authorization" },
                },
              ],
            },
          ]);
        },
      );

      await t.test(
        "OpenClaw uses Installation-wide approval for configured Completions and overridden Responses",
        async () => {
          const template = await createTemplate(
            "Shared custom OpenAI-compatible inference",
            undefined,
            [
              post("llm.example.test", 443, "/v1/responses"),
              post("llm.example.test", 443, "/v1/chat/completions"),
            ],
          );
          const source = await createStaticSource("Shared custom LLM key", {
            connectionTemplateId: template.id,
          });
          const completionsConfig = await request(
            "POST",
            `${base}/configurations`,
            {
              kind: "agent",
              values: {
                agents: {
                  defaults: {
                    model: { primary: "openai/custom-chat" },
                    models: {
                      "openai/custom-chat": { agentRuntime: { id: "openclaw" } },
                    },
                  },
                },
                models: {
                  providers: {
                    openai: {
                      api: "openai-completions",
                      baseUrl: "https://llm.example.test/v1",
                      models: [
                        {
                          id: "custom-chat",
                          contextWindow: 128000,
                          maxTokens: 8192,
                          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                        },
                      ],
                    },
                  },
                },
              },
            },
            201,
          );

          const agent = await createDedicatedAgent(`Custom OpenClaw ${randomUUID()}`, {
            configurationId: completionsConfig.id,
            sourceId: source.id,
          });
          const completions = await deploy(agent.id);
          assert.deepEqual(completions.credentialSources, [
            sourceSnapshot(source.id, template.id, 1),
          ]);
          assert.deepEqual(completions.credentialDeployment?.bindings, [
            modelBinding(source.id, "openai"),
          ]);
          assert.deepEqual(completions.credentialDeployment?.injectionPolicies, [
            {
              bindingRef: "model",
              allowedRequests: [
                {
                  ...modelRequest(ANY_EXECUTABLE, "llm.example.test", 443, "/v1/chat/completions"),
                  presentation: { header: "authorization" },
                },
              ],
            },
          ]);

          const agentPath = `${base}/agents/${agent.id}`;
          await request("PATCH", agentPath, { configurationId }, 200);
          const override = responses("https://llm.example.test/v1");
          const overridden = await deploy(agent.id, override);
          assert.deepEqual(overridden.credentialDeployment?.injectionPolicies, [
            {
              bindingRef: "model",
              allowedRequests: [
                {
                  ...modelRequest(ANY_EXECUTABLE, "llm.example.test", 443, "/v1/responses"),
                  presentation: { header: "authorization" },
                },
              ],
            },
          ]);

          const completionsOnly = await createTemplate("Completions only", namespaceId, [
            post("llm.example.test", 443, "/v1/chat/completions"),
          ]);
          const restricted = await createStaticSource("Completions only key", {
            connectionTemplateId: completionsOnly.id,
          });
          await request(
            "PATCH",
            agentPath,
            {
              configurationId,
              harnessAuth: { method: "credential_source", sourceId: restricted.id },
              credentialSources: [{ sourceId: restricted.id }],
            },
            200,
          );
          await assertRefused(agent.id, override);
        },
      );

      await t.test(
        "static Source enrollment rejects OAuth and cross-Namespace Templates",
        async () => {
          const foreignTemplate = await createTemplate("Foreign Namespace LLM", otherNamespaceId, [
            post("llm.example.test", 8443, "/v1/responses"),
          ]);
          for (const [name, connectionTemplateId, status] of [
            ["Invalid OAuth template static key", installationOAuthTemplate.id, 409],
            ["Cross-namespace template key", foreignTemplate.id, 404],
          ] as const) {
            const secret = randomUUID();
            material.push(secret);
            await request(
              "POST",
              `${base}/credential-sources`,
              { name, type: "static", connectionTemplateId, secret },
              status,
            );
          }
        },
      );
    });

    const currentMetadata = await pool.query<{ metadata: string }>(
      "SELECT to_jsonb(s)::text AS metadata FROM occ.credential_sources AS s WHERE s.namespace_id = ANY($1::text[])",
      [scannedNamespaces],
    );
    assert.ok(currentMetadata.rows.length > 0);
    for (const value of material) {
      assert.equal(
        publicResponses.some((body) => body.includes(value)),
        false,
      );
      assert.equal(metadata.rows[0].metadata.includes(value), false);
      assert.equal(
        currentMetadata.rows.some((row) => row.metadata.includes(value)),
        false,
      );
      assert.equal(JSON.stringify(logs).includes(value), false);
      const leaked = await pool.query(
        "SELECT count(*)::int AS count FROM occ.audit_events AS a WHERE namespace_id = ANY($1::text[]) AND to_jsonb(a)::text LIKE $2",
        [scannedNamespaces, `%${value}%`],
      );
      assert.equal(leaked.rows[0].count, 0);
    }
  },
);
