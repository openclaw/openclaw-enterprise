import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

import { KubernetesObjectApi } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import { googleWorkloadIdentity } from "../helpers/google-workload-identity.ts";
import { RenewableAccessTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { openShellProviderName } from "../../apps/controller/src/backends/openshell/backend.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import {
  installTokenServiceDriver,
  readGoogleIdentity,
  gatewayStartupSourceDelivery,
} from "../../apps/controller/src/composition/token-service.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts";
import { openShellCredentialProviderName } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import { openShellPolicyBaselineDigest } from "../../apps/controller/src/drivers/sandbox/openshell/policy.ts";
import { stagedCredentialPolicies } from "../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import {
  bundledReleases,
  managedMcpInstalls,
} from "../../apps/controller/src/drivers/plugin/managed-catalog.ts";
import { refreshCodexOAuthGrant } from "../../apps/controller/src/drivers/token-service/codex-device-authorization.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import {
  ANY_EXECUTABLE,
  injectionRequestMatch,
  type AgentRevision,
  type ComputeRevisionContext,
  type ConnectionEndpoint,
  type CredentialProxyDriver,
  type CredentialSourceReference,
  type CredentialUpdateNotification,
  type IAMDriver,
  type ResolvedCredential,
} from "../../packages/contracts/src/index.ts";
import {
  DependencyUnavailableError,
  OpenClawController,
  ResourceStateConflictError,
  ScopeViolationError,
} from "../../packages/occ/src/index.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createTestConfigurationDriver } from "../helpers/configuration-driver.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { jsonLineDestination } from "../helpers/json-lines.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { grpc, loader, openShellService, type Grpc } from "../helpers/openshell-grpc-sdk.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { databaseUrl } from "../helpers/postgres-database.mjs";
import { assertSameAnswer } from "../helpers/refusal-answers.ts";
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
import { modelAccount } from "../helpers/model-account.ts";
import {
  sharedRsaKeyPair,
  sharedRsaPrivateKeyPem,
} from "../fixtures/repository-credentials/shared-keys.ts";
import {
  loopbackOAuthIssuer,
  oauthIssuerWithTransport,
  verifiedJwtClaims,
} from "../helpers/oauth-issuer.ts";

import {
  assertNoStagedCredentialMaterial,
  observeGateway,
  stagedCredentialRequests,
  stagedCredentialWork,
} from "./staged-credential-binding-fixture.ts";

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
  const attachmentRequests: string[] = [];
  const executions: string[] = [];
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
          status: { phase: "WORKSPACE_PHASE_ACTIVE" },
        },
      };
    },
    GetSandbox: (request) => {
      const entry = sandboxes.get(String(request.name));
      return entry && { sandbox: entry.sandbox };
    },
    StopSandbox: (request) => {
      assert.equal((request.workspace_scope as Wire).workspace, workspace);
      const entry = sandboxes.get(String(request.name));
      if (!entry) {
        return undefined;
      }
      if (sandboxCleanupRefused) {
        throw Object.assign(new Error("Controlled Sandbox stop refusal"), {
          code: grpc.status.FAILED_PRECONDITION,
        });
      }
      entry.sandbox.status = { phase: "SANDBOX_PHASE_STOPPED" };
      return { sandbox: entry.sandbox };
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
        policy_source: 1,
        policy_validation_failure_mode: "fail_closed",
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
      attachmentRequests.push(String(request.provider));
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
  server.addService(
    { ExecSandbox: service.ExecSandbox! },
    {
      ExecSandbox(call: Grpc.ServerWritableStream<Wire, Wire>) {
        executions.push(String(call.request.sandbox));
        call.write({ exit: { exit_code: 0 } });
        call.end();
      },
    },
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
      const { bindings } = revision.credentialDeployment;
      const request = bindings[0]!.injectionPolicy.allowedRequests[0]!;
      // The fixture starts after activation. Keep the create-time idle baseline so the
      // real Driver can verify the policy before it removes an attached Provider route.
      const { idle, admitted } = stagedCredentialPolicies(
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
            "openclaw.dev/managed-policy-baseline-v1": openShellPolicyBaselineDigest(idle),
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
    attachmentRequests,
    executions,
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
    // The selected controller handles consent; the original controller owns token renewal.
    const modelLogin = await modelAccount(t);
    const logs: unknown[] = [];
    const { app, controller, createApp, inject, pool, principal, state, adminAccount } =
      await createPostgresAgentApp(t, {
        label: "staged-agent-credential-binding",
        authSecret: "staged-agent-credential-binding-session-secret",
        requestAudit: true,
        controllerOptions: {
          ...installationControllerOptions(undefined),
          oauthIssuer: modelLogin.issuer.operations,
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
          recordOperations: true,
        },
        appOptions: {
          publicOrigin: "https://console.oce.localhost",
          logger: createOccLogger({
            component: "managed-source-enrollment-test",
            destination: jsonLineDestination(logs),
          }),
          provisionAuthAccount: (
            ...args: Parameters<ReturnType<typeof createPostgresAuthAccountProvisioner>>
          ) => provision(...args),
        },
      });
    const waitForAudit = () =>
      waitUntil(
        "staged Agent audit delivery",
        () => state.auditDelivery.health().queuedEvents === 0,
      );
    // The HTTP queue forwards each denial to State before its request result.
    // State alone can be idle while the HTTP queue still holds those events.
    const waitForRequestResult = (requestId: string) =>
      waitUntil("staged Agent request result audit", async () => {
        const result = await pool.query(
          "SELECT 1 FROM occ.audit_events WHERE action='openclaw.api.request.result' AND details->'__occAuditMetadata'->>'requestId'=$1",
          [requestId],
        );
        return result.rows.length > 0;
      });
    const provision = createPostgresAuthAccountProvisioner({
      state,
      installationId: controller.installation.id,
    });
    await controller.applyIAMConfiguration();
    // The selected owner and Secret Driver are concrete; only the Kubernetes API transport is simulated.
    const { core, driver } = useInstallationSecretDriver(controller);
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
    const googleToken = join(await temporaryDirectory(t, "google-workload-"), "token");
    const owner: OCCTokenServiceDriver = new OCCTokenServiceDriver(
      "selected-owner",
      controller.installation.id,
      driver,
      instanceId,
      state,
      { notifyCredentialUpdated: notify },
      new RenewableAccessTokens(
        state,
        driver,
        controller.resolveConnectionClient.bind(controller),
        refreshCodexOAuthGrant,
        undefined,
        {
          mintSigningGrant: (source, signal) => owner.mintSigningGrant(source, signal),
          readGoogleIdentity() {
            // Use OCC's source selection, with the Pod projection in a temporary directory.
            const identity = readGoogleIdentity();
            return identity === "gke" ? identity : { ...identity, file: googleToken };
          },
        },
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

    const sourceCountsBeforeCustody: number[] = [];
    const createSecret = core.createNamespacedSecret.bind(core);
    const observer = t.mock.method(
      core,
      "createNamespacedSecret",
      async (request: Parameters<typeof createSecret>[0]) => {
        // An independent connection must not see an OCC reservation before TokenService takes custody.
        const existing = await pool.query(
          "SELECT count(*)::int AS count FROM occ.credential_sources WHERE namespace_id=$1",
          [namespaceId],
        );
        sourceCountsBeforeCustody.push(existing.rows[0].count);
        return createSecret(request);
      },
    );
    const enrollmentMaterial = randomUUID();
    const material: string[] = [enrollmentMaterial];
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
      destinations: [{ methods: ["GET"], host: "api.example.test", port: 443, path: "/v1/**" }],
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
      destinations: [{ methods: ["GET"], host: "api.example.test", port: 443, path: "/shared/**" }],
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
    const oauthTemplate = await inject("POST", "/connection-templates", {
      displayName: "Installed OAuth access",
      mode: "oauth",
      oauthMetadata: {
        grantType: "authorization_code",
        setup: "manual",
        issuer: "https://identity.example.test",
        authorizationUrl: "https://identity.example.test/authorize",
        tokenUrl: "https://identity.example.test/token",
        scopes: ["api.read"],
      },
      destinations: [{ host: "api.example.test", path: "/v1/**" }],
    });
    assert.equal(oauthTemplate.statusCode, 201, oauthTemplate.body);
    const oauthTemplateId: string = oauthTemplate.json().data.id;
    const wrongMode = remember(
      await inject("POST", `${base}/credential-sources`, {
        ...selectedBody,
        connectionTemplateId: oauthTemplateId,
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
      destinations: [{ methods: ["GET"], host: "api.example.test", port: 443, path: "/v2/**" }],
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
    observer.mock.restore();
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
      for (const privateField of ["secret", "secrets", "driverId", "tokenServiceInstanceId"]) {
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
    assert.ok(recorded);
    assert.equal(JSON.stringify(recorded).includes(enrollmentMaterial), false);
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
    const expectedBlocker = { kind: "credential sources", count: 1, ids: [sourceId] };
    assert.deepEqual(await sourceBlocker(), expectedBlocker);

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
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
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
    await waitForRequestResult(deniedEnrollment.json().meta.requestId);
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
    await waitForAudit();
    const denialAudit = await waitFor("source update denial record", async () => {
      const result = await pool.query(
        `SELECT kind,outcome FROM occ.audit_events
       WHERE action='openclaw.credential_sources.update' AND resource_id=$1 AND actor_id=$2`,
        [sourceId, authorId],
      );
      return result.rows.length > 0 ? result : undefined;
    });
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
    await waitForAudit();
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
      const rejectedUpdate = t.mock.method(
        driver,
        "update",
        async () => {
          throw new errorType(`Controlled supplier failure ${submittedMaterial}`);
        },
        { times: 1 },
      );
      const refused = remember(
        await memberRequest("PATCH", sourcePath, { secret: submittedMaterial }),
      );
      assert.equal(rejectedUpdate.mock.callCount(), 1);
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
      await waitForAudit();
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

    // A deployer who loses exact source authority is denied before the embedded delivery check.
    assert.equal(
      (await inject("DELETE", `${base}/iam/access-bindings/${authorGrant.json().data.id}`))
        .statusCode,
      204,
    );
    const deniedDeploy = await memberRequest("POST", `${base}/agents/${agent.id}/deploy`, {
      development: true,
    });
    assert.equal(deniedDeploy.statusCode, 403, deniedDeploy.body);
    // The administrator's deploy must grant the previously ungranted Agent principal to reach
    // the delivery refusal. That same transaction must roll back its Role, binding, and audit.
    const authorizedDeploy = await inject("POST", `${base}/agents/${agent.id}/deploy`, {
      development: true,
    });
    assert.equal(authorizedDeploy.statusCode, 409, authorizedDeploy.body);
    assert.match(authorizedDeploy.json().error.message, /do not support direct Source delivery/);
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
      driver,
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
    t.mock.method(
      driver,
      "delete",
      async () => {
        throw new Error("Controlled retirement failure");
      },
      { times: 1 },
    );
    const retirementFailed = remember(await inject("DELETE", sourcePath));
    assert.equal(retirementFailed.statusCode, 503, retirementFailed.body);
    assert.equal((await inject("GET", sourcePath)).json().data.state, "deleting");
    assert.deepEqual(await sourceBlocker(), expectedBlocker);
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
    await waitForAudit();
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
    // Once retirement removes the Source, a retry must report absence.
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
    const requestAudit = await waitFor("durable HTTP request audit record", async () => {
      const result = await pool.query(
        "SELECT count(*)::int AS count FROM occ.audit_events WHERE namespace_id=$1 AND action='openclaw.api.request.result'",
        [namespaceId],
      );
      return result.rows[0].count > 0 ? result : undefined;
    });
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
    const slack = managedMcpInstalls.find(({ id }) => id === "occ-plugin:slack@1.0.1");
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
        { ...grant, id: "graph", binary: ANY_EXECUTABLE, host: "graph.microsoft.com" },
        customCodexGrant,
        customCodexV2Grant,
        customOpenClawGrant,
        { ...rangedGrant, ports: [{ from: 1, to: 65535 }] },
      ],
      runtime: { nativeWorkerSupport: "custom-image" },
    };
    // The fixture already saved its startup ceiling. Delegate these test routes
    // explicitly before composing replicas; startup configuration cannot replace them.
    const ceiling = await controller.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    await controller.updateInstallationSandboxNetworkPolicyCeiling(
      principal.id,
      ceiling.version,
      installation.sandboxNetworkPolicyCeiling,
    );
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
    const {
      deferReconcileWork,
      activateRevisionDirectly,
      withCustody,
      withWorker,
      waitForStopWork,
      waitForReconcileWork,
    } = stagedCredentialWork({
      namespaceId,
      pool,
      state,
      secretDriver: driver,
      tokenServiceId: owner.id,
    });

    const nativeOptions = {
      computeId: controller.selectedDriver("compute").id,
      tokenServiceId: "occ",
      core,
      gatewayClient: nativeTransport.client,
    };
    const sandboxOnly = await loadSelectedOpenShellAgentInstallation(t, {
      ...nativeOptions,
      installation: structuredClone(installation),
      proxyId: null,
    });
    const runtime = await loadSelectedOpenShellAgentInstallation(t, {
      ...nativeOptions,
      installation,
      proxyId: "openshell-delivery",
    });
    const admissionClients = Reflect.get(runtime.computeDriver, "apiClients");
    const credentialDeliveryRegistration = runtime.credentialDeliveryRegistration;
    assert.ok(credentialDeliveryRegistration);
    const sandbox = runtime.sandboxDriver;
    assert.ok(sandbox);
    const proxy = credentialDeliveryRegistration.require("credential_proxy");
    assert.ok(proxy instanceof OpenShellCredentialProxyDriver);
    assert.notEqual(proxy.id, sandbox.id);
    const credentialSourceDelivery = credentialSourceDeliveryBinding(runtime);
    assert.ok(credentialSourceDelivery);
    const pluginDriver = new OCCPluginDriver();
    async function selectedController(drivers: typeof runtime) {
      const selected = new OpenClawController(controller.installation, {
        state,
        ...installationControllerOptions(drivers),
        oauthIssuer: modelLogin.issuer.operations,
        credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
        gatewayStartupSourceDelivery: gatewayStartupSourceDelivery(withCustody(drivers)),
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
      selected.installPluginDrivers([pluginDriver]);
      selected.registerDriver(owner);
      selected.selectDriver("token_service", owner.id);
      assert.equal(
        await selected.activateTokenServiceInstance(owner.id, storeIdentity),
        instanceId,
      );
      return selected;
    }
    const nativeController = await selectedController(runtime);
    assert.equal(nativeController.selectedDriver("credential_proxy"), proxy);

    const nativeApp = createApp(nativeController);

    const { request, expectChat, createStaticSource, createDedicatedAgent } =
      stagedCredentialRequests({
        namespaceId,
        inject,
        app: nativeApp,
        remember,
        material,
        defaults: () => ({ configurationId, sourceId: nativeSource.id }),
      });
    // First Agent reads this capability before enrolling the model key.
    const sandboxOnlyApp = createApp(await selectedController(sandboxOnly));
    const unpaired = await request("GET", "/installation", undefined, 200, sandboxOnlyApp);
    assert.equal(unpaired.capabilities.dedicatedModelDelivery, undefined);
    assert.equal(unpaired.capabilities.savedModelProviders, undefined);
    const paired = await request("GET", "/installation", undefined, 200);
    assert.equal(paired.capabilities.dedicatedModelDelivery, "proxy");
    assert.equal(paired.capabilities.savedModelProviders, true);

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

    // This Bearer slot cannot accept a static Source, even for an approved destination.
    const graph = bundledReleases.find(({ id }) => id === "occ-plugin:microsoft-graph@1.0.1");
    assert.ok(graph);
    const graphTemplate = await request(
      "POST",
      "/connection-templates",
      {
        namespaceId,
        displayName: "Graph Plugin access",
        mode: "static",
        destinations: [
          { methods: ["GET"], host: "graph.microsoft.com", port: 443, path: "/v1.0/me/events" },
        ],
      },
      201,
    );
    const graphTemplateId: string = graphTemplate.id;
    const graphSource = await createStaticSource("Graph Source", {
      connectionTemplateId: graphTemplateId,
    });
    const pluginSelection = (sourceId: string) => ({
      [graph.id]: {
        enabled: true,
        releaseSha256: graph.digest,
        driverPolicy: { credentials: { account: sourceId } },
      },
    });
    const graphSelection = pluginSelection(graphSource.id);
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
      { configurationId, plugins: graphSelection },
      nativeApp,
    );
    assert.equal(deniedSelection.statusCode, 403, deniedSelection.body);
    await waitForRequestResult(deniedSelection.json().meta.requestId);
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
          resource: { kind: "credential_source", namespaceId, id: graphSource.id },
        },
      },
    ]);
    // The generic Source is valid for a draft Harness. A Plugin also requires a Template.
    const missingTemplate = pluginSelection(providerlessId);
    const preflight = (plugins: typeof graphSelection) => ({
      configuration: { kind: "agent", values: createHarnessConfiguration("openclaw", "gpt-4.1") },
      executionMode: "dedicated",
      harnessAuth: { method: "api_key" },
      plugins,
    });
    const deniedPreflight = await memberRequest(
      "POST",
      `${base}/agents/validate`,
      preflight(graphSelection),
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

    // A valid static Template cannot make its Source eligible for Graph's account slot.
    const refusedSlot = await inject(
      "PATCH",
      updateUrl,
      { configurationId, plugins: graphSelection },
      nativeApp,
    );
    assert.equal(refusedSlot.statusCode, 400, refusedSlot.body);
    assert.match(refusedSlot.json().error.message, /matches the reviewed credential slot/);
    const unchanged = await inject("GET", updateUrl, undefined, nativeApp);
    assert.equal(unchanged.statusCode, 200, unchanged.body);
    assert.equal(Object.hasOwn(unchanged.json().data, "plugins"), false);
    assert.deepEqual(unchanged.json().data.credentialSources, [{ sourceId: nativeSource.id }]);
    for (const id of [graphSource.id, providerlessId]) {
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
    const storedGrant = await driver.withValue(custody.secret, async (value) => value);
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
      await driver.withValue(custody.secret, async (value) => value === storedGrant),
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
      driver.withValue(custody.secret, async () => true),
      {
        message: "The Kubernetes Secret backend is unavailable.",
      },
    );

    const dedicatedNetwork = `${base}/agents/${dedicatedId}/sandbox-policy/networking`;
    await request("PATCH", `${dedicatedNetwork}/editing`, { enabled: true }, 200);
    // Exact and wildcard rules for one port conflict even on separate executables.
    // OpenShell needs one address allowlist for that connection.
    const mixedAddressScopes = await request(
      "POST",
      `${dedicatedNetwork}/validate`,
      {
        expectedVersion: 1,
        additions: [grant, wildcardGrant],
      },
      200,
    );
    assert.equal(mixedAddressScopes.success, false);
    assert.match(
      mixedAddressScopes.error.details[0].message,
      /cannot combine public-only and private access/,
    );

    // Isolate the credential conflict. This wildcard fits the ceiling, but it
    // would bypass the bound model Source's request restriction.
    const wildcardEdit = { expectedVersion: 1, additions: [wildcardGrant] };
    const wildcardPreview = await request(
      "POST",
      `${dedicatedNetwork}/validate`,
      wildcardEdit,
      200,
    );
    assert.equal(wildcardPreview.success, false);
    assert.match(
      wildcardPreview.error.details[0].message,
      /wildcard network rule covers the model credential host/,
    );
    const wildcardSave = await inject("PUT", dedicatedNetwork, wildcardEdit, nativeApp);
    assert.equal(wildcardSave.statusCode, 409, wildcardSave.body);
    assert.equal(
      wildcardSave.json().error.message,
      "A saved wildcard network rule covers the model credential host. Make the rule exact or remove it.",
    );
    const initialPolicy = (await request("GET", dedicatedNetwork, undefined, 200)).policy;
    assert.deepEqual(initialPolicy.additions, []);
    assert.deepEqual(await deploymentEffects(nativeSource.id, dedicatedAgent), noDeploymentEffects);
    // Port 443 belongs to the model for every executable. The saved rules keep that port.
    const modelEdit = { expectedVersion: 1, additions: [grant, ambiguousGrant] };
    const modelPreview = await request("POST", `${dedicatedNetwork}/validate`, modelEdit, 200);
    assert.equal(modelPreview.success, true, JSON.stringify(modelPreview.error));
    const responsesOnly = [
      { host: grant.host, port: 443, requests: [{ method: "POST", path: "/v1/responses" }] },
    ];
    assert.deepEqual(modelPreview.data, {
      additions: modelEdit.additions,
      restrictions: responsesOnly,
    });
    // Policy editors can still see which submitted port narrows when Source read is denied.
    // The approved method and path remain private.
    const editor = await request(
      "POST",
      `${base}/iam/roles`,
      {
        name: "Agent network editor",
        permissions: [
          { action: "read", resourceKind: "agent" },
          { action: "manage_policy", resourceKind: "agent" },
          { action: "update", resourceKind: "sandbox_policy" },
        ],
      },
      201,
    );
    for (const [resourceKind, resourceId] of [
      ["agent", dedicatedId],
      ["sandbox_policy", initialPolicy.id],
    ]) {
      await request(
        "POST",
        `${base}/iam/access-bindings`,
        {
          subjectKind: "identity",
          subjectId: authorId,
          roleId: editor.id,
          resourceKind,
          resourceId,
        },
        201,
      );
    }
    const hidden = await memberRequest(
      "POST",
      `${dedicatedNetwork}/validate`,
      modelEdit,
      nativeApp,
    );
    assert.equal(hidden.statusCode, 200, hidden.body);
    assert.deepEqual(hidden.json().data.data.restrictions, [
      { host: grant.host, port: 443, requests: [] },
    ]);
    const editorSave = await memberRequest("PUT", dedicatedNetwork, modelEdit, nativeApp);
    assert.equal(editorSave.statusCode, 200, editorSave.body);
    const persistedPolicy = await pool.query(
      "SELECT document->'additions' AS additions FROM occ.sandbox_policies WHERE namespace_id=$1 AND agent_id=$2",
      [namespaceId, dedicatedId],
    );
    assert.deepEqual(persistedPolicy.rows[0]?.additions, modelEdit.additions);
    // The saved Agent still needs a Proxy. Only the paired controller may deploy it.
    const noProxy = await inject(
      "POST",
      `${base}/agents/${dedicatedId}/deploy`,
      {},
      sandboxOnlyApp,
    );
    assert.equal(noProxy.statusCode, 409, noProxy.body);
    assert.match(
      noProxy.json().error.message,
      /Sandbox and Credential Proxy have no qualified staged credential enforcement/,
    );
    assert.deepEqual(await deploymentEffects(nativeSource.id, dedicatedAgent), noDeploymentEffects);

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
    assert.ok(revision);
    // Persist the distinct installed identities so Worker startup and cleanup resolve each owner.
    assert.equal(revision.sandboxDriverId, sandbox.id);
    assert.equal(revision.credentialDeployment?.proxyDriverId, proxy.id);
    assert.deepEqual(revision.credentialDeployment?.driver, credentialDeliveryRegistration.ref);
    assert.deepEqual(
      revision?.credentialDeployment?.bindings.map(({ injectionPolicy }) => injectionPolicy),
      [
        {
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
      ],
    );

    assert.deepEqual(
      revision?.credentialDeployment?.networkAccessPolicy.allowed,
      revision?.credentialDeployment?.bindings[0]?.injectionPolicy.allowedRequests.map(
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
      binary: "/**",
      host: "graph.microsoft.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path: "/v1.0/me/events" },
    };
    const pluginBinding = {
      bindingRef: "plugin-structural-check",
      injectionPolicy: {
        allowedRequests: [{ ...pluginRequest, presentation: { header: "authorization" } }],
      },
      sourceRef: { kind: "credential_source", namespaceId, id: graphSource.id },
      consumer: {
        kind: "plugin",
        pluginId: graph.id,
        requirement: "account",
        connection: "default",
      },
      projection: {
        environment: "MICROSOFT_GRAPH_TOKEN",
      },
    };
    mixedSpec.plugins = {
      driver: { id: pluginDriver.id, implementation: pluginDriver.implementation },
      plugins: graphSelection,
      publicNetworkRequests: [],
    };
    mixedSpec.credential_sources.push({
      sourceId: graphSource.id,
      sourceType: "static",
      tokenServiceInstanceId: instanceId,
      connectionTemplate: { id: graphTemplateId, version: 1 },
    });
    mixedSpec.credential_deployment.networkAccessPolicy.allowed.push(pluginRequest);
    mixedSpec.credential_deployment.bindings.push(pluginBinding);
    const structurallyValid = async (spec: unknown) =>
      (
        await pool.query("SELECT occ.credential_deployment_is_valid($1::jsonb,$2) AS valid", [
          JSON.stringify(spec),
          namespaceId,
        ])
      ).rows[0].valid;
    assert.equal(
      await structurallyValid(mixedSpec),
      true,
      "a mixed policy preserves the exact model/Harness linkage",
    );
    for (const publicNetworkRequests of [
      undefined,
      [{ pluginId: "not-selected", request: pluginRequest }],
      [{ pluginId: graph.id, request: { ...pluginRequest, host: "elsewhere.example.org" } }],
    ]) {
      assert.equal(
        await structurallyValid({
          ...mixedSpec,
          plugins: { ...mixedSpec.plugins, publicNetworkRequests },
        }),
        false,
        "new staged revisions require Plugin approvals tied to an enabled owner and an admitted rule",
      );
    }
    const missingReceipt = structuredClone(mixedSpec);
    delete missingReceipt.credential_sources[1].connectionTemplate;
    assert.equal(
      await structurallyValid(missingReceipt),
      false,
      "a Plugin binding requires its admitted Template version",
    );
    const missingModel = structuredClone(mixedSpec);
    missingModel.credential_deployment.bindings.shift();
    missingModel.credential_sources.shift();
    assert.equal(
      await structurallyValid(missingModel),
      false,
      "managed Harness auth requires its model binding",
    );
    const numericRef = structuredClone(mixedSpec);
    numericRef.credential_deployment.bindings[1].bindingRef = 1;
    assert.equal(await structurallyValid(numericRef), false, "a bindingRef must be a JSON string");
    const missingSelector = structuredClone(mixedSpec);
    delete missingSelector.credential_deployment.networkAccessPolicy.allowed.at(-1).requestPolicy;
    delete missingSelector.credential_deployment.bindings[1].injectionPolicy.allowedRequests[0]
      .requestPolicy;
    // The network grant covers the whole destination, but injecting a Plugin credential
    // still requires a request selector.
    const requestShape = await pool.query(
      "SELECT occ.deployment_request_matches_have_valid_shape($1::jsonb) AS network, occ.credential_injection_rules_are_valid($2::jsonb) AS injection",
      [
        JSON.stringify(missingSelector.credential_deployment.networkAccessPolicy.allowed),
        JSON.stringify(
          missingSelector.credential_deployment.bindings[1].injectionPolicy.allowedRequests,
        ),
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
    // The reverse edit order can leave an older wildcard in saved policy. Deployment
    // must recheck the new model binding before it provisions any resources.
    const codexAgent = await request(
      "POST",
      `${base}/agents`,
      {
        name: `Native Codex ${randomUUID()}`,
        configurationId: codexConfiguration.id,
        executionMode: "dedicated",
        harnessAuth: null,
      },
      201,
    );
    await setNetworkingAdditions(codexAgent.id, [wildcardGrant], 1, true);
    await request(
      "PATCH",
      `${base}/agents/${codexAgent.id}`,
      {
        configurationId: codexConfiguration.id,
        harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
        credentialSources: [{ sourceId: nativeSource.id }],
      },
      200,
    );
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
    assert.deepEqual(
      codexRevision?.credentialDeployment?.bindings.map(({ injectionPolicy }) => injectionPolicy),
      [
        {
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
      ],
    );

    assert.deepEqual(
      codexRevision?.credentialDeployment?.networkAccessPolicy.allowed,
      codexRevision?.credentialDeployment?.bindings[0]?.injectionPolicy.allowedRequests.map(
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
    assert.deepEqual(
      searchableRevision?.credentialDeployment?.bindings.map(
        ({ injectionPolicy }) => injectionPolicy,
      ),
      [
        {
          allowedRequests: ["/v1/responses", "/v1/alpha/search"]
            .map((path) => ({
              binary: ANY_EXECUTABLE,
              host: codexGrant.host,
              ports: codexGrant.ports,
              requestPolicy: { type: "http", method: "POST", path },
            }))
            .map((request) => ({ ...request, presentation: { header: "authorization" } })),
        },
      ],
    );

    assert.deepEqual(
      searchableRevision?.credentialDeployment?.networkAccessPolicy.allowed,
      searchableRevision?.credentialDeployment?.bindings[0]?.injectionPolicy.allowedRequests.map(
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
        destinations: [{ methods: ["POST"], ...slack.endpoint }],
      },
      201,
    );
    const slackSource = await createStaticSource("Slack withdrawal Source", {
      connectionTemplateId: slackTemplate.id,
    });
    const withSlack = {
      plugins: {
        [slack.id]: {
          enabled: true,
          releaseSha256: slack.digest,
          driverPolicy: {
            servers: {
              [slack.slotId]: { sourceId: slackSource.id, tools: { slack_search_public: {} } },
            },
          },
        },
      },
    };
    const twoSourceAgent = await createDedicatedAgent("Shared withdrawal claim", withSlack);
    const twoSourcePath = `${base}/agents/${twoSourceAgent.id}`;
    await setNetworkingAdditions(twoSourceAgent.id, [grant], 1, true);
    const twoSourceDeployment = await request("POST", `${twoSourcePath}/deploy`, {}, 202);
    const twoSourceRevision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, twoSourceAgent.id, twoSourceDeployment.id),
    );
    assert.ok(twoSourceRevision?.credentialDeployment);
    assert.deepEqual(
      twoSourceRevision.plugins?.publicNetworkRequests,
      [],
      "a credential-only Plugin records that it has no public network requests",
    );
    assert.deepEqual(
      twoSourceRevision.credentialDeployment.bindings.map(({ sourceRef }) => sourceRef.id),
      [nativeSource.id, slackSource.id],
    );
    // Queue a separate Slack revision with no saved additions before switching
    // the Kubernetes transport from admission to Worker operations.
    const queuedPlugin = await createDedicatedAgent("Queued Slack policy", withSlack);
    const queuedPath = `${base}/agents/${queuedPlugin.id}`;
    const queuedRevision = await request("POST", `${queuedPath}/deploy`, {}, 202);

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
    const finishActivation = async (revisionId: string) => {
      // Finish the simulated activation of the seeded OpenShell Sandbox.
      const activated = await pool.query(
        `UPDATE occ.controller_work
         SET state = 'succeeded', reason_code = 'REVISION_ACTIVATED', completed_at = clock_timestamp()
         WHERE idempotency_key = $1 AND state = 'queued'`,
        [`agent_revision:${revisionId}:reconcile`],
      );
      assert.equal(activated.rowCount, 1);
    };
    // A saved edit is for the next deployment. The active revision and
    // its frozen credential requests must remain unchanged through a stale write.
    const future = { expectedVersion: 2, additions: [rangedGrant] };
    const activePreview = await request("POST", `${dedicatedNetwork}/validate`, future, 200);
    assert.deepEqual(activePreview.data.restrictions, responsesOnly);
    await request("PUT", dedicatedNetwork, future, 200);
    await request("PUT", dedicatedNetwork, { expectedVersion: 2, additions: [] }, 409);
    const activeView = await request("GET", dedicatedNetwork, undefined, 200);
    assert.deepEqual(activeView.policy.additions, future.additions);
    assert.equal(activeView.configuration.actions.apply.available, false);
    assert.deepEqual(
      (
        await state.read((view) =>
          view.revisions.findRevision(namespaceId, dedicatedId, revision.id),
        )
      )?.sandboxPolicy,
      revision.sandboxPolicy,
    );
    // The original test selected this TokenService owner directly. Give worker composition the
    // same private-store identity that production startup reads before selecting that owner.
    await driver.create(
      {
        installationId: controller.installation.id,
        id: `token-service-store-identity:${driver.id}`,
      },
      storeIdentity,
    );
    // A wildcard still covers the name but removes the Plugin's authority
    // to reach private DNS answers. The queued revision must not start.
    const approved = await nativeController.getInstallationSandboxNetworkPolicyCeiling(
      principal.id,
    );
    const changed = await nativeController.updateInstallationSandboxNetworkPolicyCeiling(
      principal.id,
      approved.version,
      approved.rules.map((rule) =>
        rule.id === slackGrant.id ? { ...rule, host: "*.slack.com" } : rule,
      ),
    );
    const preparePlugin = t.mock.method(runtime.computeDriver, "prepareRevision");
    try {
      const key = `agent_revision:${queuedRevision.id}:reconcile`;
      const refused = await withWorker({ ...runtime, pluginDrivers: [pluginDriver] }, () =>
        waitFor("the queued Plugin ceiling refusal", async () => {
          const work = await state.read((view) => view.operations.findWork(key));
          assert.equal(
            preparePlugin.mock.calls.some(({ arguments: [r] }) => r.id === queuedRevision.id),
            false,
            "a revision outside the current Plugin ceiling reached Compute",
          );
          return work?.state === "failed_permanent" ? work : undefined;
        }),
      );
      assert.equal(refused.reasonCode, "SANDBOX_POLICY_CEILING_CHANGED");
    } finally {
      preparePlugin.mock.restore();
      await nativeController.updateInstallationSandboxNetworkPolicyCeiling(
        principal.id,
        changed.version,
        approved.rules,
      );
    }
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

      // The active Codex model uses api.openai.com. Its credential must not block a
      // disjoint addition, but a delegated wildcard must not bypass the model's HTTP rules.
      const networking = `${base}/agents/${siblingId}/sandbox-policy/networking`;
      const readPolicy = () => request("GET", networking, undefined, 200);
      // The active pointer is visible before the Harness has finished activating.
      // A deployment retry can still restore its original rules in this interval.
      const activating = await readPolicy();
      assert.equal(activating.configuration.actions.apply.available, false);
      for (const additions of [undefined, []]) {
        await request(
          "POST",
          `${networking}/apply`,
          { expectedVersion: activating.policy.version, revisionId: siblingRevision.id, additions },
          409,
        );
      }
      assert.deepEqual((await readPolicy()).policy, activating.policy);

      await finishActivation(siblingRevision.id);
      const view = await readPolicy();
      assert.equal(view.protectedExecution, false);
      assert.equal(view.configuration.actions.apply.available, true);
      const edit = {
        expectedVersion: view.policy.version,
        additions: [customCodexGrant, customCodexV2Grant],
      };
      assert.equal((await request("POST", `${networking}/validate`, edit, 200)).success, true);
      // Removing a Source from the draft cannot loosen or disclose the running
      // credential policy. The wildcard now passes draft review but not live apply.
      await request(
        "PATCH",
        `${base}/agents/${siblingId}`,
        { configurationId: codexConfiguration.id, harnessAuth: null, credentialSources: [] },
        200,
      );
      const wildcard = { ...edit, additions: [wildcardGrant] };
      assert.equal((await request("POST", `${networking}/validate`, wildcard, 200)).success, true);
      const refused = await inject(
        "POST",
        `${networking}/apply`,
        { ...wildcard, revisionId: siblingRevision.id },
        nativeApp,
      );
      assert.equal(refused.statusCode, 409, refused.body);
      assert.equal(
        refused.json().error.message,
        "The requested additions conflict with the running revision's credential policy.",
      );
      assert.deepEqual((await readPolicy()).policy, view.policy);

      const loadedEndpoints = async () => {
        const { policy } = await nativeTransport.client.getPolicyStatus(
          { workspace: kubernetesNamespace, sandbox: siblingSandboxName },
          t.signal,
        );
        return Object.values(policy.network_policies as Record<string, Wire>).flatMap(
          ({ endpoints }) => endpoints as Wire[],
        );
      };
      const initial = await loadedEndpoints();
      const model = initial.find(({ host }) => host === grant.host);
      assert.equal((model?.credential_binding as Wire).provider, nativeProvider);
      const saved = await request("PUT", networking, edit, 200);
      assert.deepEqual(await loadedEndpoints(), initial);
      const apply = async (additions?: (typeof customCodexGrant)[]) => {
        const queued = await request(
          "POST",
          `${networking}/apply`,
          { expectedVersion: saved.version, revisionId: siblingRevision.id, additions },
          202,
        );
        const applied = await waitFor("the staged Agent network policy", async () => {
          const { policy } = await readPolicy();
          return policy.application.state === "pending" ? undefined : policy;
        });
        assert.equal(applied.application.state, "applied", applied.application.reason);
        assert.equal(applied.applied.policyVersion, queued.version);
        return applied.version;
      };
      assert.equal(await apply(), saved.version);
      assert.ok((await loadedEndpoints()).some(({ host }) => host === customCodexV2Grant.host));

      // The Console can also save and apply in one operation. Remove just the second site.
      const liveVersion = await apply([customCodexGrant]);
      assert.equal(liveVersion, saved.version + 1);
      const live = await loadedEndpoints();
      assert.equal(
        live.some(({ host }) => host === customCodexV2Grant.host),
        false,
      );
      assert.deepEqual(
        live.filter(({ host }) => host === grant.host),
        [model],
      );
      const addition = live.find(({ host }) => host === customCodexGrant.host);
      assert.ok(addition);
      assert.deepEqual(addition.ports, [8443]);
      assert.equal(addition.credential_binding, undefined);

      // Withdrawal must preserve the live additions, not the deployment or the newer draft.
      await setNetworkingAdditions(siblingId, [customCodexV2Grant], liveVersion);
      const deployed = await state.read((unit) =>
        unit.revisions.findRevision(namespaceId, siblingId, siblingRevision.id),
      );
      assert.deepEqual(deployed?.sandboxPolicy, siblingRevision.sandboxPolicy);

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
      const remaining = await loadedEndpoints();
      assert.deepEqual(
        remaining.find(({ host }) => host === customCodexGrant.host),
        addition,
      );
      assert.equal(
        remaining.some(({ host }) => host === grant.host || host === customCodexV2Grant.host),
        false,
      );
      assert.equal(
        await nativeTransport.client.getProvider(kubernetesNamespace, nativeProvider, t.signal),
        undefined,
      );
      assert.deepEqual([...core.secrets], custodyBeforeStop);
      await request("POST", `${base}/agents/${dedicatedId}/stop`, undefined, 202);
      const result = await waitForStopWork(dedicatedId);
      assert.equal(result.state, "succeeded", result.reason_code ?? "");
      // Stop preserves the same managed Sandbox for replacement, not final deletion.
      const stopped = nativeTransport.sandbox(sandboxName)!;
      assert.equal((stopped.metadata as Wire).id, sandboxId);
      assert.equal((stopped.status as Wire).phase, "SANDBOX_PHASE_STOPPED");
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
      await finishActivation(twoSourceRevision.id);

      // A live write includes the Plugin's exact host. Check its authority both
      // at admission and when the Worker picks up an already admitted application.
      const policyPath = `${twoSourcePath}/sandbox-policy/networking`;
      const readPolicy = () => request("GET", policyPath, undefined, 200);
      const apply = {
        revisionId: twoSourceRevision.id,
        expectedVersion: (await readPolicy()).policy.version,
      };
      await request("POST", `${policyPath}/apply`, apply, 202);
      const narrowed = await nativeController.updateInstallationSandboxNetworkPolicyCeiling(
        principal.id,
        (await nativeController.getInstallationSandboxNetworkPolicyCeiling(principal.id)).version,
        changed.rules,
      );
      try {
        const failure = await withWorker(runtime, () =>
          waitFor("the live Plugin ceiling refusal", async () => {
            const { application } = (await readPolicy()).policy;
            return application.state === "pending" ? undefined : application;
          }),
        );
        assert.equal(failure.reason, "SANDBOX_POLICY_CEILING_CHANGED");
        await request("POST", `${policyPath}/apply`, apply, 409);
      } finally {
        await nativeController.updateInstallationSandboxNetworkPolicyCeiling(
          principal.id,
          narrowed.version,
          approved.rules,
        );
      }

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
      // OpenShell detaches the optional Provider, but its supervisor has not
      // confirmed revocation. A new Worker must resume without reattaching it.
      nativeTransport.receiptRevoked = false;
      try {
        await request("POST", `${sourcePath(slackSource.id)}/withdraw`, undefined, 202);
        await withWorker(runtime, async () => {
          await waitUntil("the pending Plugin revocation receipt", async () => {
            const status = await request(
              "GET",
              `${sourcePath(slackSource.id)}/withdrawal`,
              undefined,
              200,
            );
            return status.state === "pending" && status.reason === "DEPENDENCY_UNAVAILABLE";
          });
        });
        assert.deepEqual((nativeTransport.sandbox(sandboxName)!.spec as Wire).providers, [
          modelProvider,
        ]);
      } finally {
        nativeTransport.receiptRevoked = true;
      }
      // The authorized operator retries. A second requester adds a model withdrawal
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
      const endpoints = Object.values(
        (loaded.policy as Wire).network_policies as Record<string, Wire>,
      ).flatMap(({ endpoints }) => endpoints as Wire[]);
      const publicEndpoint = endpoints.find(({ host }) => host === "baseline.example.test");
      assert.ok(publicEndpoint);
      assert.equal(publicEndpoint.credential_binding, undefined);
      assert.deepEqual(
        endpoints.flatMap(({ credential_binding }) =>
          credential_binding ? [(credential_binding as Wire).provider] : [],
        ),
        [modelProvider],
      );
      assert.equal(
        (await request("GET", twoSourcePath, undefined, 200)).activeRevisionId,
        twoSourceRevision.id,
      );
      assert.deepEqual([...core.secrets], custodyBeforeStop);
      await waitForAudit();
      const { rows: audit } = await pool.query(
        `SELECT actor_id, outcome, details->'credentialSourceIds' AS sources FROM occ.audit_events
         WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw'`,
        [namespaceId, twoSourceAgent.id],
      );
      assert.equal(audit.length, 3);
      assert.deepEqual(
        audit.find(({ outcome }) => outcome === "failure"),
        {
          outcome: "failure",
          actor_id: principal.id,
          sources: [slackSource.id],
        },
      );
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
                  { host: "api.openai.com", port: 443, path: "/v1/files/**", methods: ["GET"] },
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
          proxyId: proxy.id,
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
        "during-attach",
        "OpenShell refuses attachment after Source revocation during Gateway authentication",
      ],
      [
        "during-exec",
        "OpenShell refuses activation after Source revocation during Gateway authentication",
      ],
      [
        "unchanged",
        "OpenShell attaches and activates with unchanged Source operate after Provider authentication",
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
                  { host: "api.openai.com", port: 443, path: "/v1/files/**", methods: ["GET"] },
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
          proxyId: proxy.id,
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
        // The fixture supplies placement. Keep the selected Sandbox and the Worker's
        // dispatch callback in the path through ExecSandbox on the loopback peer.
        const activate = sub.mock.method(
          k8sCompute,
          "activateRevision",
          (revision: AgentRevision, context?: ComputeRevisionContext) =>
            iamRuntime.sandboxDriver!.activateStagedHarness!({
              kubernetes: retirementClients,
              namespace: placedNamespace,
              revision,
              signal: sub.signal,
              dispatchStagedWrite: context?.dispatchStagedWrite,
            }),
        );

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
          // Only the selected write waits for the bearer file. All calls still use the production client
          // and the same gRPC peer. The initial Worker checks have already passed.
          const path = join(await temporaryDirectory(sub, "openshell-iam-"), "bearer");
          execFileSync("mkfifo", ["-m", "600", path]);
          const gated = new GrpcOpenShellGatewayClient({
            endpoint: nativeTransport.endpoint,
            auth: { mode: "bearerTokenFile", path },
          });
          sub.after(() => gated.close());
          if (timing === "during-attach") {
            const attach = nativeTransport.client.attachSandboxProviderWithReceipt.bind(
              nativeTransport.client,
            );
            sub.mock.method(
              nativeTransport.client,
              "attachSandboxProviderWithReceipt",
              (...args: Parameters<typeof attach>) =>
                args[2] === directProvider
                  ? gated.attachSandboxProviderWithReceipt(...args)
                  : attach(...args),
            );
          } else if (timing === "during-exec") {
            sub.mock.method(nativeTransport.client, "execSandbox", gated.execSandbox.bind(gated));
          } else {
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
          }
          releaseBearer = async () => {
            let writer: number | undefined;
            try {
              // The nonblocking open proves a reader is present. Keep the writer off the
              // thread pool, whose only available thread may be waiting in the SDK read.
              writer = await waitFor("OpenShell Gateway bearer read", () => {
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
                (await nativeTransport.client.getProvider(
                  kubernetesNamespace,
                  directProvider,
                  sub.signal,
                )) !== undefined,
                timing === "during-attach" || timing === "during-exec",
              );
              if (timing !== "unchanged") {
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
              assert.deepEqual(
                nativeTransport.executions.filter((name) => name === iamSandboxName),
                [iamSandboxName],
              );
              assert.ok(
                (
                  (nativeTransport.sandbox(iamSandboxName)!.spec as Wire).providers as string[]
                ).includes(directProvider),
              );
              return;
            }
            const settled = await waitFor("OpenShell Source operate denial", async () => {
              const { rows } = await pool.query<{ state: string; reason_code: string | null }>(
                "SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND idempotency_key=$3",
                [namespaceId, iamAgentId, reconcileKey],
              );
              assert.equal(
                nativeTransport.executions.includes(iamSandboxName),
                false,
                "Gateway received activation after Source operate was revoked",
              );
              return rows[0]?.state === "failed_permanent" ? rows[0] : undefined;
            });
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
              timing !== "before-resolution",
              "late revocations happen after direct Source resolution",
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
            assert.equal(activate.mock.callCount(), timing === "during-exec" ? 1 : 0);
            // Count requests at the peer. Cleanup cannot hide an unauthorized attachment.
            assert.equal(
              nativeTransport.attachmentRequests.includes(directProvider),
              timing === "during-exec",
            );

            await waitUntil(
              `persisted authorization_denial for ${iamRevision.servicePrincipalId} operate on ${directSourceId}`,
              async () => {
                const auditEvents = await state.transact((unit) => unit.audit.list());
                return auditEvents.some(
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
              },
            );
          },
          2,
          (event) => {
            passCompleted.push(event);
          },
        );
      });
    }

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
          const readConfirmation = async () => {
            const { rows } = await pool.query(
              "SELECT actor_id, details->>'revisionId' AS revision_id FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw' AND outcome='success'",
              [namespaceId, mixedAgent.id],
            );
            return rows;
          };
          const checkWithdrawal = async () => {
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
            await waitForAudit();
            const { rows: audit } = await pool.query(
              "SELECT count(*)::int AS count FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND action='openclaw.agents.lifecycle.credentials_withdraw' AND outcome='success'",
              [namespaceId, mixedAgent.id],
            );
            assert.equal(audit[0].count, 0);

            // On replay, the Worker can confirm that the exact Sandbox has stopped even when
            // the target ConfigMap vanished with the Namespace. Per-Agent revocation does not
            // imply that the Source-owned Provider was retired.
            nativeTransport.sandboxCleanupRefused = false;
            await request("POST", `${mixedAgentPath}/stop`, undefined, 202);
            const retried = await waitForStopWork(
              mixedAgent.id,
              "the mixed Agent Stop work to settle",
            );
            assert.equal(retried.state, "succeeded", retried.reason_code ?? "");
            const stoppedSandbox = nativeTransport.sandbox(mixedSandboxName)!;
            assert.equal((stoppedSandbox.metadata as Wire).id, mixedSandboxId);
            assert.equal((stoppedSandbox.status as Wire).phase, "SANDBOX_PHASE_STOPPED");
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
            await waitUntil(
              "credential withdrawal confirmation audit",
              async () => (await readConfirmation()).length > 0,
            );
          };
          // The Worker owns a separate audit queue. Its shutdown must finish delivery
          // before the final read can rule out a second confirmation.
          let auditShutdownTimedOut = false;
          await withWorker(runtime, checkWithdrawal, undefined, (event) => {
            if (
              event.event === "audit.delivery_health" &&
              event.reasonCode === "AUDIT_SHUTDOWN_TIMEOUT"
            ) {
              auditShutdownTimedOut = true;
            }
          });
          assert.equal(auditShutdownTimedOut, false, "Worker audit delivery timed out at shutdown");
          assert.deepEqual(await readConfirmation(), [
            { actor_id: principal.id, revision_id: mixedRevision.id },
          ]);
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
          assert.deepEqual(
            next.credentialDeployment.bindings.map(({ injectionPolicy }) => injectionPolicy),
            [
              {
                allowedRequests: requests.map((request) => ({
                  ...request,
                  presentation: { header: "authorization" },
                })),
              },
            ],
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
          host: "a*i.crm.example",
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
          proxyId: proxy.id,
          core,
          gatewayClient: directTransport.client,
        });

        function buildStagedController(overrides: {
          readonly supportsCredentialDeployment?: NonNullable<
            ConstructorParameters<typeof OpenClawController>[1]
          >["supportsCredentialDeployment"];
        }) {
          const staged = new OpenClawController(controller.installation, {
            state,
            ...installationControllerOptions(directRuntime),
            oauthIssuer,
            credentialSourceDelivery: credentialSourceDeliveryBinding(directRuntime),
            namespaceLifecycleBindings: directRuntime.namespaceLifecycleBindings,
            backends: directRuntime.installation.backend,
            recordOperations: true,
            ...(overrides.supportsCredentialDeployment === undefined
              ? {}
              : { supportsCredentialDeployment: overrides.supportsCredentialDeployment }),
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
        // This fixture already has saved rules. Delegate these API routes explicitly;
        // another controller's startup seed cannot replace the saved ceiling.
        const directCeiling =
          await defaultOpenShellController.getInstallationSandboxNetworkPolicyCeiling(principal.id);
        await defaultOpenShellController.updateInstallationSandboxNetworkPolicyCeiling(
          principal.id,
          directCeiling.version,
          directInstallation.sandboxNetworkPolicyCeiling,
        );
        sub.after(async () => {
          // Restore the parent fixture's model routes for the following scenarios.
          const current =
            await defaultOpenShellController.getInstallationSandboxNetworkPolicyCeiling(
              principal.id,
            );
          await defaultOpenShellController.updateInstallationSandboxNetworkPolicyCeiling(
            principal.id,
            current.version,
            directCeiling.rules,
          );
        });
        assert.equal(
          await defaultOpenShellController.activateTokenServiceInstance(owner.id, storeIdentity),
          instanceId,
        );
        const defaultOpenShellApp = createApp(defaultOpenShellController);

        const directRequest = async (
          method: string,
          path: string,
          body: object | undefined,
          expectedStatus: number,
          targetApp = defaultOpenShellApp,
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
              destinations: [
                { methods: ["GET"], host: "api.crm.example", port: 443, path: "/v1/**" },
              ],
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
          mode: "oauth",
          oauthMetadata: {
            grantType: "authorization_code",
            setup: "manual",
            issuer,
            authorizationUrl: `${issuer}/authorize`,
            tokenUrl,
            scopes: ["billing:read", "billing:write"],
            authorizationParameters: {},
          },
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
        assert.equal(billingTemplate.current.oauthMetadata.configured, true);
        assert.equal(billingTemplate.current.oauthMetadata.useSharedCallback, false);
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
              destinations: [
                { methods: ["*"], host: "api.crm.example", port: 443, path: "/v1/**" },
              ],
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
                { methods: ["GET"], host: "api.crm.example", port: 8443, path: "/v1/**" },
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
              destinations: [{ methods: ["GET"], host: "10.0.0.10", port: 443, path: "/v1/**" }],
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
                { methods: ["GET"], host: "api.crm.example", port: 443, path: "/v1/my%20report" },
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
              mode: "oauth",
              oauthMetadata: {
                grantType: "authorization_code",
                setup: "manual",
                issuer,
                authorizationUrl: `${issuer}/authorize`,
                tokenUrl,
                scopes: ["read"],
                authorizationParameters: {},
              },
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
              mode: "oauth",
              oauthMetadata: {
                grantType: "authorization_code",
                setup: "manual",
                issuer,
                authorizationUrl: `${issuer}/authorize`,
                tokenUrl,
                scopes: ["read"],
                authorizationParameters: {},
              },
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
              mode: "oauth",
              oauthMetadata: {
                grantType: "authorization_code",
                setup: "manual",
                issuer,
                authorizationUrl: `${issuer}/authorize`,
                tokenUrl,
                scopes: ["read"],
                authorizationParameters: {},
                configured: false,
                useSharedCallback: false,
              },
              destinations: [
                { host: "api.billing.example", port: 443, path: "/v2/**", methods: ["GET"] },
              ],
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
              mode: "oauth",
              oauthMetadata: {
                grantType: "authorization_code",
                setup: "mcp_discovery",
                issuer,
                authorizationUrl: `${issuer}/authorize`,
                tokenUrl,
                scopes: ["read"],
                authorizationParameters: {},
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
              },
              destinations: [{ host: "mcp.example.test", port: 443, path: "/mcp" }],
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
        const memberSession = await signInToControllerApp(defaultOpenShellApp, {
          email: memberEmail,
          password: memberPassword,
        });
        const unauthorizedDraft = await defaultOpenShellApp.inject({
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
          const orderedDenial = await defaultOpenShellApp.inject({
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
                { methods: ["GET"], host: "api.foreign.example", port: 443, path: "/v1/**" },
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
        const deployOpenClaw = async () =>
          (await directRequest("POST", `${directBase}/agents/${openclawAgent.id}/deploy`, {}, 202))
            .data;
        const readOpenClaw = (id: string) =>
          state.read((view) =>
            view.revisions.findRevision(directNamespaceId, openclawAgent.id, id),
          );
        const deployPolicy = async () => {
          const stored = await readOpenClaw((await deployOpenClaw()).id);
          assert.ok(stored?.credentialDeployment);
          return stored.credentialDeployment;
        };
        const directL4 = (policy: NonNullable<AgentRevision["credentialDeployment"]>) =>
          policy.networkAccessPolicy.allowed.filter(
            ({ host, requestPolicy }) =>
              requestPolicy === undefined &&
              (host === "api.crm.example" || host === "api.billing.example"),
          );

        const withoutRule = await deployPolicy();
        const directRoutes = withoutRule.bindings
          .filter(({ bindingRef }) => bindingRef.startsWith("credential_source:"))
          .flatMap(({ injectionPolicy }) => injectionPolicy.allowedRequests);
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
        const withRules = await deployPolicy();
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

        const wildcardDenied = await directRequest(
          "PUT",
          networkingPath,
          { expectedVersion: 2, additions: [crmWildcardGrant, billingGrant] },
          409,
          defaultOpenShellApp,
        );
        assert.equal(
          wildcardDenied.error.message,
          "A saved wildcard network rule covers a direct credential host. Make the rule exact or remove it.",
        );

        await directRequest(
          "PUT",
          networkingPath,
          { expectedVersion: 2, additions: [crmGrant, billingGrant] },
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
                  methods: ["POST"],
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
        const slackPlugins = {
          [slack.id]: {
            enabled: true,
            releaseSha256: slack.digest,
            driverPolicy: {
              servers: {
                [slack.slotId]: { sourceId: slackSource.id, tools: { slack_search_public: {} } },
              },
            },
          },
        };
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
              plugins: slackPlugins,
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
              plugins: slackPlugins,
            },
            201,
          )
        ).data;
        await directRequest("POST", `${directBase}/agents/${pluginOnlyAgent.id}/deploy`, {}, 202);

        // Pause after the model and CRM reads. Billing is last, and its Source lock
        // lets an independent session edit either earlier Template before the recheck.
        const deploySession = await signInToControllerApp(defaultOpenShellApp, adminAccount);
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
          await waitForAudit();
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
              defaultOpenShellApp.inject({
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

        const saveCrmMethods = async (methods: string[]) => {
          const result = await directRequest(
            "PATCH",
            `/connection-templates/${crmTemplateV1.id}`,
            {
              mode: "static",
              destinations: [
                { methods: ["GET"], host: "api.crm.example", port: 443, path: "/v1/contacts/**" },
                { methods, host: "api.crm.example", port: 443, path: "/v1/contacts" },
              ],
            },
            200,
          );
          return result.data.current.version;
        };

        // Narrow CRM before widening Billing. No committed state authorizes
        // both the old CRM routes and the new Billing methods.
        await expectTemplateRace(openclawAgent, modelSource.id, {}, async () => {
          assert.equal(await saveCrmMethods(["POST", "PUT"]), 2);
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
              defaultOpenShellApp,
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

        // Withdraw only PUT. Read both revisions after redeployment to verify the old policy stayed frozen.
        const original = await deployOpenClaw();
        assert.equal(await saveCrmMethods(["POST"]), 3);
        const admittedOpenClaw = await deployOpenClaw();
        const previous = await readOpenClaw(original.id);
        const storedOpenClaw = await readOpenClaw(admittedOpenClaw.id);
        assert.ok(previous?.credentialDeployment);
        assert.ok(storedOpenClaw?.credentialDeployment);
        assert.deepEqual(
          storedOpenClaw.credentialSources?.find(({ sourceId }) => sourceId === crmSource.id),
          {
            sourceId: crmSource.id,
            sourceType: "static",
            tokenServiceInstanceId: instanceId,
            connectionTemplate: { id: crmTemplateV1.id, version: 3 },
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
          storedOpenClaw.credentialDeployment.bindings
            .filter(({ consumer }) => consumer.kind === "credential_source")
            .map(({ injectionPolicy: _rules, ...binding }) => binding),
          [
            {
              bindingRef: `credential_source:${crmSource.id}`,
              sourceRef: {
                kind: "credential_source",
                namespaceId: directNamespaceId,
                id: crmSource.id,
              },
              consumer: { kind: "credential_source" },
              projection: { environment: "CRM_API_TOKEN" },
            },
            {
              bindingRef: `credential_source:${billingSource.id}`,
              sourceRef: {
                kind: "credential_source",
                namespaceId: directNamespaceId,
                id: billingSource.id,
              },
              consumer: { kind: "credential_source" },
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
        for (const [policy, methods] of [
          [previous.credentialDeployment, ["POST", "PUT"]],
          [storedOpenClaw.credentialDeployment, ["POST"]],
        ] as const) {
          const crm = policy.bindings.find(
            ({ bindingRef }) => bindingRef === `credential_source:${crmSource.id}`,
          );
          const routes = [
            ...methods.map((method) => ({ type: "http", method, path: "/v1/contacts" })),
            { type: "http", method: "GET", path: "/v1/contacts/**" },
          ].map((requestPolicy) => ({
            binary: ANY_EXECUTABLE,
            host: "api.crm.example",
            ports: [{ from: 443, to: 443 }],
            requestPolicy,
          }));
          assert.deepEqual(
            crm?.injectionPolicy.allowedRequests,
            routes.map((route) => ({ ...route, presentation: { header: "authorization" } })),
          );
          assert.deepEqual(
            policy.networkAccessPolicy.allowed.filter(
              (rule) => rule.host === "api.crm.example" && rule.requestPolicy,
            ),
            routes,
          );
        }
        assert.deepEqual(
          storedOpenClaw.credentialDeployment.bindings.find(
            ({ bindingRef }) => bindingRef === `credential_source:${billingSource.id}`,
          )?.injectionPolicy,
          {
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
          ...installationControllerOptions(directRuntime),
          oauthIssuer,
          credentialSourceDelivery: credentialSourceDeliveryBinding(directRuntime),
          namespaceLifecycleBindings: directRuntime.namespaceLifecycleBindings,
          backends: directRuntime.installation.backend,
          recordOperations: true,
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
        await waitForRequestResult(spDeniedDeploy.meta.requestId);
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
                { methods: ["GET"], host: "api.openai.com", port: 443, path: "/v1/files/**" },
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
        const modelRequests = sharedGrantPolicy.bindings.find(
          ({ bindingRef }) => bindingRef === "model",
        )?.injectionPolicy.allowedRequests;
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
          mode: "oauth",
          oauthMetadata: {
            grantType: "authorization_code",
            setup: "manual",
            issuer: origin,
            authorizationUrl: `${origin}/authorize`,
            tokenUrl: `${origin}/token`,
            scopes: ["ledger:read"],
            authorizationParameters: {},
          },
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
          "Reconnect the direct Source after its OAuth setup, issuer, or token endpoint changes.",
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

        // Embedded OpenClaw on OpenShell and Kubernetes without a Sandbox must fail closed.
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
          defaultOpenShellApp,
        );
        assert.match(embeddedSandboxRefused.error.message, /only dedicated Harness execution/i);
        const unsupportedGateway = await directRequest(
          "POST",
          `${directBase}/agents/${embeddedAgent.id}/deploy`,
          { development: true },
          409,
          app,
        );
        assert.match(unsupportedGateway.error.message, /do not support direct Source delivery/);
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
        async function startDelivery(drivers: typeof directRuntime) {
          const openShellController = new OpenClawController(controller.installation, {
            state,
            ...installationControllerOptions(drivers),
            oauthIssuer,
            credentialSourceDelivery: credentialSourceDeliveryBinding(drivers),
            namespaceLifecycleBindings: drivers.namespaceLifecycleBindings,
            backends: drivers.installation.backend,
            recordOperations: true,
          });
          for (const capability of ["iam", "configuration", "secret"] as const) {
            const selected = controller.selectedDriver(capability);
            openShellController.registerDriver(selected);
            openShellController.selectDriver(capability, selected.id);
          }
          openShellController.registerDriver(drivers.computeDriver);
          openShellController.selectDriver("compute", drivers.computeDriver.id);
          installSelectedSandboxDrivers(openShellController, drivers);
          openShellController.installPluginDrivers([new OCCPluginDriver()]);
          const deliveryLogs: unknown[] = [];
          await installTokenServiceDriver(openShellController, withCustody(drivers), state, {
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

          return { openShellController, deliveryLogs, sourceRevisionResolver };
        }
        const { openShellController, deliveryLogs, sourceRevisionResolver } =
          await startDelivery(directRuntime);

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
                overlap: {
                  name: "overlap",
                  binaries: [{ path: ANY_EXECUTABLE }],
                  endpoints: [{ host: crmGrant.host, ports: [443] }],
                },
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

        // Reload with unchanged bindings and an additional protected address.
        // The original Sandbox still enforces its previous exclusions.
        const changedInstallation = structuredClone(directInstallation);
        changedInstallation.drivers.compute.configuration.network.excludedCidrs.push(
          "192.168.57.200/32",
        );
        const changedRuntime = await loadSelectedOpenShellAgentInstallation(sub, {
          installation: changedInstallation,
          computeId: directRuntime.computeDriver.id,
          tokenServiceId: "occ",
          proxyId: proxy.id,
          core,
          gatewayClient: directTransport.client,
        });
        const changed = await startDelivery(changedRuntime);
        await assert.rejects(
          changed.sourceRevisionResolver!(
            billingSourceRef,
            openclawAgent.id,
            admittedOpenClaw.id,
            sub.signal,
          ),
          DependencyUnavailableError,
        );
        assert.partialDeepStrictEqual(changed.deliveryLogs.at(-1), {
          reason: "sandbox_network_changed",
          revisionId: admittedOpenClaw.id,
        });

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
              methods: ["POST"],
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
              methods: ["GET"],
              host: "api.crm.example",
              port: 443,
              path: "/v1/contacts/current",
            };
            for (const [template, destination, version] of [
              [modelTemplate, modelDestination, 2],
              [crmTemplateV1, crmDestination, 4],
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
                  connectionTemplate: { id: crmTemplateV1.id, version: 4 },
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
              saved.credentialDeployment.bindings
                .filter(({ bindingRef }) => bindingRef !== billingRef)
                .map(({ injectionPolicy: _rules, ...binding }) => binding),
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
                  consumer: { kind: "credential_source" },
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
              saved.credentialDeployment.bindings
                .filter(({ bindingRef }) => bindingRef !== billingRef)
                .map(({ bindingRef, injectionPolicy }) => ({ bindingRef, ...injectionPolicy })),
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
            const head = { ...crmDestination, methods: ["HEAD"] };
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
              await waitForAudit();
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

    await t.test("model Connection Templates", async (t) => {
      const retirementClients = Reflect.get(compute, "apiClients");
      assert.ok(Reflect.set(compute, "apiClients", admissionClients));
      t.after(() => {
        assert.ok(Reflect.set(compute, "apiClients", retirementClients));
      });

      const post = (host: string, port: number, path: string) => ({
        methods: ["POST"],
        host,
        port,
        path,
      });
      const create = (path: string, body: object) => request("POST", path, body, 201);
      const createTemplate = (
        displayName: string,
        namespaceId: string | undefined,
        destinations: ReturnType<typeof post>[],
      ) =>
        create("/connection-templates", { displayName, namespaceId, mode: "static", destinations });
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
      const modelBinding = (
        sourceId: string,
        providerId: string,
        route: ReturnType<typeof modelRequest>,
      ) => ({
        bindingRef: "model",
        sourceRef: { kind: "credential_source", namespaceId, id: sourceId },
        consumer: { kind: "model", providerId },
        projection: { environment: "OPENAI_API_KEY" },
        injectionPolicy: {
          allowedRequests: [{ ...route, presentation: { header: "authorization" } }],
        },
      });
      const modelRequest = (binary: string, host: string, port: number, path: string) => ({
        binary,
        host,
        ports: [{ from: port, to: port }],
        requestPolicy: { type: "http", method: "POST", path },
      });

      await t.test(
        "named providers resolve a Namespace key into a frozen model route",
        async (scenario) => {
          const host = "inference.models.svc.cluster.local";
          const nextHost = "192.168.57.12";
          const chatPath = "/team/ai/chat/completions";
          const destinations = [post(host, 443, "/**"), post(nextHost, 8443, chatPath)];
          const template = await createTemplate("Inference", undefined, destinations);
          const key = randomUUID();
          const source = await createStaticSource("Inference key", {
            secret: key,
            connectionTemplateId: template.id,
          });
          const settings = {
            displayName: "Internal inference",
            discovery: "specific",
            baseUrl: `https://${host}`,
            protocol: "openai-responses",
            connectionTemplateIds: [template.id],
            models: ["custom-chat", "vendor/fast", "unselected"].map((id) => ({
              id,
              name: `Internal ${id}`,
              contextWindow: 32768,
              maxTokens: id === "vendor/fast" ? 2048 : 4096,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            })),
          };
          const selectedModels = settings.models.slice(0, 2);
          const provider = await request("POST", "/model-providers", settings, 201);
          // Only the inference POST is approved for the Agent. The controller uses
          // the selected Source to fetch this team's catalog before an Agent exists.
          const discoveryPath = `${base}/agents/models`;
          const lookup = { modelProviderId: provider.id, sourceId: source.id };
          let inventory: { id: string; meta?: { n_ctx: number; n_ctx_train: number } }[] = [
            { id: "unpublished" },
            { id: "custom-chat", meta: { n_ctx: -1, n_ctx_train: 131072 } },
          ];
          const requests: string[] = [];
          scenario.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
            requests.push(url);
            assert.equal(init.method ?? "GET", "GET");
            assert.equal(init.redirect, "error");
            assert.ok(new Headers(init.headers).get("authorization") === `Bearer ${key}`);
            return Response.json({ data: inventory });
          });
          const denied = await memberRequest("POST", discoveryPath, lookup, nativeApp);
          assert.equal(denied.statusCode, 403, denied.body);
          await request(
            "POST",
            discoveryPath,
            { ...lookup, baseUrl: "https://elsewhere.example.test" },
            400,
          );
          const padded = await createStaticSource("Key with trailing newline", {
            secret: key + "\n",
            connectionTemplateId: template.id,
          });
          await request("POST", discoveryPath, { ...lookup, sourceId: padded.id }, 400);
          assert.deepEqual(requests, []);
          assert.deepEqual(await request("POST", discoveryPath, lookup, 200), [
            { id: "custom-chat", name: "Internal custom-chat" },
          ]);
          assert.deepEqual(requests, [`https://${host}/models`]);
          inventory = [{ id: key }];
          await request("POST", discoveryPath, lookup, 503);
          inventory = [];
          assert.deepEqual(await request("POST", discoveryPath, lookup, 200), []);
          const selection = {
            modelProviderId: provider.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: source.id },
          };
          // The draft need not copy the admin's endpoint or model limits.
          const configuration = (harness: string, alternative = "vendor/fast") => {
            const values = createHarnessConfiguration(harness, "custom-chat");
            const key = harness === "codex" ? "codex" : "openai";
            const ref = `${key}/${alternative}`;
            return {
              kind: "agent",
              values: {
                ...values,
                // Neither a disabled utility model nor a policy selector is a catalog entry.
                agents: {
                  ...values.agents,
                  defaults: {
                    ...values.agents.defaults,
                    utilityModel: "",
                    models: {
                      ...values.agents.defaults.models,
                      [ref]: { agentRuntime: { id: harness } },
                    },
                    modelPolicy: { allow: [values.agents.defaults.model, ref, `${key}/*`] },
                  },
                },
                models: {
                  providers: {
                    [key]: {
                      models: ["custom-chat", alternative].map((id) => ({ id, name: id })),
                    },
                  },
                },
              },
            };
          };
          await request(
            "POST",
            `${base}/agents/validate`,
            {
              ...selection,
              configuration: configuration("codex"),
              harnessAuth: { method: "api_key" },
            },
            204,
          );
          // Every selected row needs catalog metadata, including a non-default choice.
          const unknown = await inject(
            "POST",
            `${base}/agents/validate`,
            {
              ...selection,
              configuration: configuration("codex", "unknown"),
              harnessAuth: { method: "api_key" },
            },
            nativeApp,
          );
          assert.equal(unknown.statusCode, 400, unknown.body);
          assert.match(unknown.json().error.message, /offered by the named Model Provider/);
          // Guided provisioning must remember the provider as part of the request identity.
          // Retrying the same request without it would otherwise use the Installation default.
          nativeController.selectDriver("configuration", guidedConfigurationDriver.id);
          try {
            const guided = {
              ...selection,
              requestId: `req_${randomUUID()}`,
              name: `Guided provider ${randomUUID()}`,
              configuration: configuration("codex"),
            };
            const job = await request("POST", `${base}/agents/provision`, guided, 202);
            const replay = await request("POST", `${base}/agents/provision`, guided, 202);
            assert.equal(job.provisioning.workId, replay.provisioning.workId);
            await request(
              "POST",
              `${base}/agents/provision`,
              { ...guided, modelProviderId: undefined },
              409,
            );
          } finally {
            nativeController.selectDriver("configuration", originalConfigurationDriver.id);
          }
          const codex = await request(
            "POST",
            `${base}/configurations`,
            configuration("codex"),
            201,
          );
          const input = {
            ...selection,
            name: `Named Codex ${randomUUID()}`,
            configurationId: codex.id,
            credentialSources: [{ sourceId: source.id }],
          };
          const first = await request("POST", `${base}/agents`, input, 201);
          assert.equal(first.modelProviderId, provider.id);
          const path = `${base}/agents/${first.id}`;
          // The same URL on another template cannot authorize this provider.
          const other = await createTemplate("Different authority", undefined, destinations);
          const wrong = await createStaticSource("Other key", { connectionTemplateId: other.id });
          await request("POST", discoveryPath, { ...lookup, sourceId: wrong.id }, 409);
          assert.equal(requests.length, 3);
          await request(
            "PATCH",
            path,
            {
              configurationId: codex.id,
              harnessAuth: { method: "credential_source", sourceId: wrong.id },
              credentialSources: [{ sourceId: wrong.id }],
            },
            409,
          );
          await assertRefused(
            first.id,
            responses(settings.baseUrl),
            "A named Model Provider cannot be combined with a Harness override.",
          );
          const original = await deploy(first.id);
          assert.equal(original.harness.modelProviderId, provider.id);
          assert.partialDeepStrictEqual(original.configuration, {
            agents: { defaults: { model: "codex/custom-chat" } },
            models: { providers: { codex: { models: selectedModels } } },
          });
          assert.deepEqual(original.credentialSources, [sourceSnapshot(source.id, template.id, 1)]);
          const route = modelRequest(ANY_EXECUTABLE, host, 443, "/responses");
          assert.deepEqual(original.credentialDeployment?.networkAccessPolicy.allowed, [route]);
          assert.deepEqual(original.credentialDeployment?.bindings, [
            modelBinding(source.id, "codex", route),
          ]);

          // An Agent saved before a catalog edit cannot deploy a model the admin has removed.
          const changed = await request(
            "PUT",
            `/model-providers/${provider.id}`,
            {
              ...settings,
              models: [{ id: "replacement" }],
              expectedSettingsFingerprint: provider.settingsFingerprint,
            },
            200,
          );
          const refused = remember(await inject("POST", `${path}/deploy`, {}, nativeApp));
          assert.equal(refused.statusCode, 400, refused.body);
          assert.match(refused.json().error.message, /must be offered by the named Model Provider/);

          // A later deployment gets the new route. Recovery of the old one keeps the original.
          const replacement = {
            ...settings,
            baseUrl: `https://${nextHost}:8443/team/ai`,
            protocol: "openai-completions",
            discovery: "all",
            models: [selectedModels[0]],
          };
          await request(
            "PUT",
            `/model-providers/${provider.id}`,
            {
              ...replacement,
              expectedSettingsFingerprint: changed.settingsFingerprint,
            },
            200,
          );
          const previous = await state.read((view) =>
            view.revisions.findRevision(namespaceId, first.id, original.id),
          );
          assert.deepEqual(previous?.harness.configuration, {
            modelProvider: {
              protocol: settings.protocol,
              baseUrl: settings.baseUrl,
              supportsStandaloneWebSearch: false,
            },
          });
          // Only the first model has an admin override. The second keeps its discovered window.
          inventory = ["custom-chat", "vendor/fast"].map((id) => ({
            id,
            meta: { n_ctx: 65536, n_ctx_train: 131072 },
          }));
          const choices = await request("POST", discoveryPath, lookup, 200);
          assert.deepEqual(choices, [
            { id: "custom-chat", name: "Internal custom-chat", contextWindow: 65536 },
            { id: "vendor/fast", name: "vendor/fast", contextWindow: 65536 },
          ]);
          assert.equal(requests.at(-1), `${replacement.baseUrl}/models`);
          const draft = configuration("openclaw", choices[1]!.id);
          draft.values.models.providers.openai!.models = choices;
          const native = await request("POST", `${base}/configurations`, draft, 201);
          const second = await request(
            "POST",
            `${base}/agents`,
            {
              ...input,
              name: `Named OpenClaw ${randomUUID()}`,
              configurationId: native.id,
            },
            201,
          );
          const revision = await deploy(second.id);
          const nextRoute = modelRequest(ANY_EXECUTABLE, nextHost, 8443, chatPath);
          assert.deepEqual(revision.credentialDeployment?.networkAccessPolicy.allowed, [nextRoute]);
          assert.deepEqual(
            revision.credentialDeployment?.bindings.map(({ injectionPolicy }) => injectionPolicy),
            [
              {
                allowedRequests: [{ ...nextRoute, presentation: { header: "authorization" } }],
              },
            ],
          );
          assert.partialDeepStrictEqual(revision.configuration, {
            agents: { defaults: { model: "openai/custom-chat" } },
            models: {
              providers: {
                openai: {
                  models: [selectedModels[0], choices[1]],
                  baseUrl: replacement.baseUrl,
                  api: replacement.protocol,
                },
              },
            },
          });
          await request(
            "PATCH",
            `/connection-templates/${template.id}`,
            {
              mode: "static",
              destinations: [post(nextHost, 8443, "/v1/chat/completions")],
            },
            200,
          );
          await assertRefused(second.id, {});
          await request("POST", discoveryPath, lookup, 409);
          assert.equal(
            requests.length,
            4,
            "deployment and a withdrawn route do not fetch the catalog",
          );
          const cleared = await request("PATCH", path, { modelProviderId: null }, 200);
          assert.equal(cleared.modelProviderId, undefined);
        },
      );

      const sources = base + "/credential-sources";
      const resolveSource = (sourceRef: CredentialSourceReference) =>
        owner.resolveCredential(
          { sourceRef, tokenServiceInstanceId: instanceId },
          AbortSignal.timeout(5000),
        );
      function checkGoogleCustody(
        issuer: Awaited<ReturnType<typeof googleWorkloadIdentity>>,
        ...records: unknown[]
      ) {
        const secrets = [...issuer.subjects, issuer.federated, issuer.gke.token, ...issuer.tokens];
        material.push(...secrets);
        const serialized = JSON.stringify(records);
        for (const secret of secrets) {
          assert.ok(!serialized.includes(secret));
        }
      }

      // A Namespace creator can register ordinary credentials, but only an Installation
      // administrator can enroll a service account through WIF or JWT Bearer.
      // Collection grants come from configured roles, not the exact-resource IAM route.
      const creatorRole = "role-" + randomUUID();
      await pool.query("INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)", [
        creatorRole,
        "Namespace Source creator",
        JSON.stringify([{ action: "create", resourceKind: "credential_source" }]),
      ]);
      await pool.query(
        "INSERT INTO occ.iam_access_bindings (id,namespace_id,identity_subject_id,role_id) VALUES ($1,$2,$3,$4)",
        ["binding-" + randomUUID(), namespaceId, authorId, creatorRole],
      );
      async function assertEnrollmentRequiresAdmin(input: { connectionTemplateId: string }) {
        const choices = await memberRequest(
          "GET",
          base + "/connection-templates",
          undefined,
          nativeApp,
        );
        assert.equal(choices.statusCode, 200, choices.body);
        assert.ok(
          !choices
            .json()
            .data.some((choice: { id: string }) => choice.id === input.connectionTemplateId),
        );
        assert.equal((await memberRequest("POST", sources, input, nativeApp)).statusCode, 403);
      }

      await t.test(
        "Self-managed WIF renews a model credential only from the projected token",
        async (scenario) => {
          const serviceAccountEmail = "research@project.iam.gserviceaccount.com";
          const issuer = await googleWorkloadIdentity(scenario, serviceAccountEmail, googleToken);
          const host = "us-central1-aiplatform.googleapis.com";
          const prefix = "/v1/projects/project/locations/us-central1/endpoints/openapi";
          const route = prefix + "/chat/completions";
          const type = "gcp-workload-identity";
          const policy = (methods: string[]) => ({
            mode: type,
            destinations: [{ host, port: 443, path: route, methods }],
          });
          const template = await create("/connection-templates", {
            displayName: "Vertex AI",
            ...policy(["PUT", "POST"]),
          });
          const setMethods = (methods: string[]) =>
            request("PATCH", "/connection-templates/" + template.id, policy(methods), 200);
          // The same two stored requests round-trip as one destination, independent of order.
          const reordered = await setMethods(["POST", "PUT"]);
          assert.equal(reordered.current.version, 1);
          assert.deepEqual(reordered.current.destinations, policy(["POST", "PUT"]).destinations);
          const input = {
            name: "Research inference account",
            type,
            serviceAccountEmail,
            connectionTemplateId: template.id,
          };
          // A configured provider must not fall back to working GKE metadata
          // when its projected JWT is missing, on either issuance or renewal.
          issuer.gke.email = issuer.gke.pool;
          await request("POST", sources, input, 503);
          assert.deepEqual(issuer.exchanges, []);
          await issuer.projectToken();
          // Even with a valid projection, refuse non-admin enrollment before contacting Google.
          await assertEnrollmentRequiresAdmin(input);
          assert.deepEqual(issuer.exchanges, []);
          // IAM refusal precedes custody. The caller can safely correct the target and retry.
          const refused = remember(
            await inject(
              "POST",
              sources,
              { ...input, serviceAccountEmail: "denied@project.iam.gserviceaccount.com" },
              nativeApp,
            ),
          );
          assert.equal(refused.statusCode, 503, refused.body);
          assert.equal(refused.json().error.code, "CREDENTIAL_ISSUANCE_FAILED");
          const source = await create(sources, input);
          assert.equal(source.serviceAccountEmail, serviceAccountEmail);
          assert.equal(issuer.tokens.length, 1);
          assert.equal(issuer.exchanges.at(-1), issuer.audience);
          const keys = await createTemplate("Vertex keys", undefined, [
            post(host, 443, route),
            post(host, 443, "/other/chat/completions"),
          ]);
          const settings = {
            displayName: "Research Vertex",
            baseUrl: "https://" + host + prefix,
            protocol: "openai-completions",
            connectionTemplateIds: [keys.id, template.id],
            models: [{ id: "google/gemini-2.5-flash" }],
          };
          // The key approves this alternate route, but the workload identity does not.
          await request(
            "POST",
            "/model-providers",
            { ...settings, baseUrl: "https://" + host + "/other" },
            409,
          );
          const provider = await create("/model-providers", settings);
          const configuration = await create(base + "/configurations", {
            kind: "agent",
            values: createHarnessConfiguration("openclaw", settings.models[0]!.id),
          });
          const agentInput = {
            name: "Research Vertex Agent",
            configurationId: configuration.id,
            modelProviderId: provider.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: source.id },
            credentialSources: [{ sourceId: source.id }],
          };
          const denied = await memberRequest("POST", base + "/agents", agentInput, nativeApp);
          assert.equal(denied.statusCode, 403, denied.body);
          const agent = await create(base + "/agents", agentInput);
          const revision = await deploy(agent.id);
          assert.deepEqual(revision.credentialSources, [
            { ...sourceSnapshot(source.id, template.id, 1), sourceType: type },
          ]);
          // An inference binding never receives the Template's extra PUT permission.
          const approved = modelRequest(ANY_EXECUTABLE, host, 443, route);
          assert.deepEqual(revision.credentialDeployment?.networkAccessPolicy.allowed, [approved]);
          assert.deepEqual(
            revision.credentialDeployment?.bindings[0]?.injectionPolicy.allowedRequests,
            [{ ...approved, presentation: { header: "authorization" } }],
          );
          const original = await resolveSource(source.ref);
          assert.equal(original.credential, issuer.tokens[0]);
          // Wake the actual maintenance scan instead of waiting for the renewal window.
          await state.transact(({ oauthCredentials }) =>
            oauthCredentials.recordTokenSchedule(namespaceId, source.id, "due"),
          );
          // Renewal must read the current projection, not reuse a cached subject token.
          await issuer.removeProjection();
          await owner.maintainAccessTokenSources(100);
          assert.equal((await resolveSource(source.ref)).version, original.version);
          await issuer.projectToken();
          // Removing the impersonation grant cannot switch identities. A retry
          // must still find the due Source after Google accepts the grant again.
          issuer.deny();
          await owner.maintainAccessTokenSources(100);
          assert.equal((await resolveSource(source.ref)).version, original.version);
          // A failed exchange preserves the usable token and its original expiry.
          const retained = await request("GET", `${sources}/${source.id}`, undefined, 200);
          assert.equal(retained.state, "ready");
          assert.equal(retained.status.refresh.state, "ready");
          assert.equal(retained.status.refresh.expiresAt, original.expiresAt);
          issuer.allow();
          await owner.maintainAccessTokenSources(100);
          const renewed = await resolveSource(source.ref);
          assert.notEqual(original.version, renewed.version);
          assert.equal(renewed.credential, issuer.tokens.at(-1));
          assert.equal(issuer.tokens.length, 2);
          assert.equal(issuer.gke.tokenRequests, 0);

          // The static key still approves POST. It cannot authorize the Agent's WIF Source.
          assert.equal((await setMethods(["PUT"])).current.version, 2);
          await assertRefused(agent.id, {});
          checkGoogleCustody(issuer, source, revision);
        },
      );

      await t.test(
        "GKE WIF rejects node credentials and scopes direct API and Plugin requests",
        async (scenario) => {
          const serviceAccountEmail = "reports@project.iam.gserviceaccount.com";
          const issuer = await googleWorkloadIdentity(scenario, serviceAccountEmail, googleToken);
          issuer.useGke();
          const { gke } = issuer;
          const type = "gcp-workload-identity";
          // This Source is for direct Cloud Storage access, not model inference.
          const storage = { host: "storage.googleapis.com", port: 443, path: "/reports/latest" };
          const storagePolicy = (methods: string[]) => ({
            mode: type,
            destinations: [{ ...storage, methods }],
          });
          const reports = await create("/connection-templates", {
            displayName: "Cloud Storage reports",
            ...storagePolicy(["GET", "PUT"]),
          });
          const gkeInput = {
            type,
            serviceAccountEmail,
            name: "GKE reports account",
            connectionTemplateId: reports.id,
          };
          // Even if the node can impersonate the target, the API must require
          // direct federation from the cluster project's workload pool.
          gke.email = gke.node;
          await request("POST", sources, gkeInput, 503);
          gke.email = "other.svc.id.goog";
          await request("POST", sources, gkeInput, 503);
          assert.equal(gke.tokenRequests, 0);
          gke.email = gke.pool;
          const gkeSource = await create(sources, gkeInput);
          assert.equal(gke.tokenRequests, 1);
          // No saved Model Provider: the Agent uses its preset model and attaches WIF separately.
          const listed = await request("GET", sources, undefined, 200);
          assert.equal(
            listed.find(({ id }: { id: string }) => id === gkeSource.id)?.directCapable,
            true,
          );
          const directInput = {
            name: "Reports Agent",
            configurationId,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: gkeSource.id, environment: "REPORTS_TOKEN" },
            ],
          };
          // The member can use the model Source but not the reports Source.
          assert.equal(
            (await memberRequest("POST", base + "/agents", directInput, nativeApp)).statusCode,
            403,
          );
          const direct = await create(base + "/agents", directInput);
          const first = await deploy(direct.id);
          await state.transact(({ oauthCredentials }) =>
            oauthCredentials.recordTokenSchedule(namespaceId, gkeSource.id, "due"),
          );
          // A rescheduled API Pod sees node metadata instead. Leave the
          // renewal due until direct federation is available again.
          gke.email = gke.node;
          await owner.maintainAccessTokenSources(100);
          assert.equal(gke.tokenRequests, 1);
          assert.equal(issuer.tokens.length, 1);
          gke.email = gke.pool;
          await owner.maintainAccessTokenSources(100);
          assert.equal(gke.tokenRequests, 2);
          assert.equal(issuer.tokens.length, 2);
          assert.equal((await resolveSource(gkeSource.ref)).credential, issuer.tokens.at(-1));

          const reportsSourcePath = `${sources}/${gkeSource.id}`;
          const rotated = await request("POST", reportsSourcePath + "/rotate", undefined, 200);
          const current = await request("GET", reportsSourcePath, undefined, 200);
          assert.equal(rotated.status.refresh.state, "ready");
          assert.equal(
            rotated.status.refresh.expiresAt,
            (await resolveSource(gkeSource.ref)).expiresAt,
          );
          assert.ok(
            Date.parse(rotated.status.refresh.nextRefreshAt) <
              Date.parse(rotated.status.refresh.expiresAt),
          );
          assert.deepEqual(current.status, rotated.status);

          // Removing PUT narrows both policies on redeploy, not on the previous revision.
          await request(
            "PATCH",
            "/connection-templates/" + reports.id,
            storagePolicy(["GET"]),
            200,
          );
          const next = await deploy(direct.id);
          const previous = await state.read((view) =>
            view.revisions.findRevision(namespaceId, direct.id, first.id),
          );
          for (const [saved, version, methods] of [
            [previous, 1, ["GET", "PUT"]],
            [next, 2, ["GET"]],
          ] as const) {
            assert.ok(saved?.credentialDeployment);
            assert.deepEqual(
              saved.credentialSources?.find(({ sourceId }) => sourceId === gkeSource.id),
              { ...sourceSnapshot(gkeSource.id, reports.id, version), sourceType: type },
            );
            const routes = methods.map((method) => ({
              binary: ANY_EXECUTABLE,
              host: storage.host,
              ports: grant.ports,
              requestPolicy: { type: "http", method, path: storage.path },
            }));
            const { networkAccessPolicy, bindings } = saved.credentialDeployment;
            assert.deepEqual(
              networkAccessPolicy.allowed.filter((rule) => rule.host === storage.host),
              routes,
            );
            const binding = bindings.find(({ sourceRef }) => sourceRef.id === gkeSource.id);
            assert.deepEqual(binding?.projection, { environment: "REPORTS_TOKEN" });
            assert.deepEqual(
              binding?.injectionPolicy.allowedRequests,
              routes.map((rule) => ({ ...rule, presentation: { header: "authorization" } })),
            );
          }

          // Use the bundled HTTP Skill to check admission only, not Graph authentication.
          // Its release cannot use the Template's storage grant or write to the calendar.
          const skillTemplate = await create("/connection-templates", {
            displayName: "Bearer Skill",
            mode: type,
            destinations: [...graphTemplate.current.destinations, { ...storage, methods: ["GET"] }],
          });
          const skillSource = await create(sources, {
            ...gkeInput,
            name: "Skill account",
            connectionTemplateId: skillTemplate.id,
          });
          const skill = await createDedicatedAgent("Bearer Skill Agent", {
            plugins: pluginSelection(skillSource.id),
          });
          const skillPolicy = (await deploy(skill.id)).credentialDeployment;
          assert.ok(skillPolicy);
          assert.deepEqual(
            skillPolicy.networkAccessPolicy.allowed.filter((rule) => rule.host !== grant.host),
            [pluginRequest],
          );
          assert.deepEqual(
            skillPolicy.bindings.find(({ sourceRef }) => sourceRef.id === skillSource.id)
              ?.injectionPolicy,
            pluginBinding.injectionPolicy,
          );

          checkGoogleCustody(issuer, gkeSource, previous, next, skillSource, skillPolicy);
        },
      );

      await t.test(
        "JWT Bearer enrollment pins the signing account through model deployment and renewal",
        async (scenario) => {
          const issuer = await loopbackOAuthIssuer(scenario);
          const email = "research@project.iam.gserviceaccount.com";
          const scope = "https://www.googleapis.com/auth/cloud-platform";
          const tokens: string[] = [];
          const privateKey = sharedRsaPrivateKeyPem("inference").toString();
          material.push(privateKey);
          let offline = true;
          let grantedScope = scope;
          issuer.setTokenHandler(({ parameters }) => {
            const claims = verifiedJwtClaims(parameters, sharedRsaKeyPair("inference").publicKey);
            if (
              !claims ||
              parameters.has("scope") ||
              claims.iss !== email ||
              claims.sub !== undefined ||
              claims.scope !== scope ||
              claims.aud !== issuer.tokenUrl
            ) {
              return Response.json({ error: "invalid_grant" }, { status: 400 });
            }
            material.push(parameters.get("assertion")!);
            if (offline) {
              return "disconnect";
            }
            const token = randomUUID();
            tokens.push(token);
            material.push(token);
            return Response.json({
              access_token: token,
              token_type: "Bearer",
              expires_in: 3600,
              scope: grantedScope,
            });
          });
          const host = "us-central1-aiplatform.googleapis.com";
          const route = "/team/chat/completions";
          // The bundled Graph Skill exercises HTTP admission, not authentication to Graph.
          const events = {
            host: pluginRequest.host,
            port: 443,
            path: pluginRequest.requestPolicy.path,
          };
          const jwtTemplate = {
            mode: "oauth",
            oauthMetadata: {
              setup: "manual",
              grantType: "jwt_bearer",
              tokenUrl: issuer.tokenUrl,
              audience: issuer.tokenUrl,
              subjectMode: "omit",
              scopePlacement: "jwt",
              scopes: [scope],
            },
            destinations: [post(host, 443, route), { ...events, methods: ["GET", "PUT"] }],
          };
          const template = await create("/connection-templates", {
            ...jwtTemplate,
            displayName: "Vertex JWT",
          });
          const client = await create("/credential-clients", {
            kind: "oauth2-signing",
            displayName: "Research service",
            issuer: email,
            privateKey,
            connectionTemplateId: template.id,
            connectionTemplateVersion: template.current.version,
          });
          const input = {
            name: "Research signing account",
            type: "oauth2-jwt-bearer",
            clientId: client.id,
            connectionTemplateId: template.id,
          };
          await assertEnrollmentRequiresAdmin(input);
          assert.equal(issuer.requests.length, 0);
          // No Source has been published if exchange fails. Retry after correcting the issuer.
          const failed = remember(await inject("POST", sources, input, nativeApp));
          assert.equal(failed.statusCode, 503, failed.body);
          assert.equal(failed.json().error.code, "CREDENTIAL_ISSUANCE_FAILED");
          offline = false;
          const source = await create(sources, input);
          assert.equal(source.credentialClientId, client.id);
          assert.equal(source.connectionTemplateVersion, 1);
          assert.equal(tokens.length, 1);
          await request("DELETE", "/credential-clients/" + client.id, undefined, 409);
          const settings = {
            displayName: "Research JWT",
            baseUrl: "https://" + host + "/team",
            protocol: "openai-completions",
            connectionTemplateIds: [template.id],
            models: [{ id: "google/gemini-3.1-flash-lite" }],
          };
          const provider = await create("/model-providers", settings);
          const config = await create(base + "/configurations", {
            kind: "agent",
            values: createHarnessConfiguration("openclaw", settings.models[0]!.id),
          });
          const agentInput = {
            name: "Research JWT Agent",
            configurationId: config.id,
            modelProviderId: provider.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: source.id },
            credentialSources: [{ sourceId: source.id }],
          };
          const agent = await create(base + "/agents", agentInput);
          const revision = await deploy(agent.id);
          assert.deepEqual(revision.credentialSources, [
            { ...sourceSnapshot(source.id, template.id, 1), sourceType: input.type },
          ]);
          const approved = modelRequest(ANY_EXECUTABLE, host, 443, route);
          assert.deepEqual(revision.credentialDeployment?.networkAccessPolicy.allowed, [approved]);
          assert.deepEqual(revision.credentialDeployment?.bindings, [
            modelBinding(source.id, "openai", approved),
          ]);
          const initialAssertion = issuer.requests.at(-1)?.parameters.get("assertion");
          const original = await resolveSource(source.ref);
          assert.equal(original.credential, tokens[0]);
          // Move inference, revoke PUT and add POST on a broader subtree. Only the original
          // GET remains authorized by both the signing Client and the current Template.
          const setDestinations = (destinations: readonly ConnectionEndpoint[]) =>
            request(
              "PATCH",
              "/connection-templates/" + template.id,
              { ...jwtTemplate, destinations },
              200,
            );
          const moved = post(host, 443, "/other/chat/completions");
          await setDestinations([
            moved,
            { ...events, path: "/v1.0/me/**", methods: ["GET", "POST"] },
          ]);
          const other = await create("/model-providers", {
            ...settings,
            displayName: "Other Vertex",
            baseUrl: "https://" + host + "/other",
          });
          await request(
            "POST",
            base + "/agents",
            { ...agentInput, name: "Alternate route", modelProviderId: other.id },
            409,
          );
          const directCapable = async () => {
            const listed = await request("GET", sources, undefined, 200);
            return listed.find(({ id }: { id: string }) => id === source.id)?.directCapable;
          };
          assert.equal(await directCapable(), true);
          const direct = await create(base + "/agents", {
            name: "Calendar API",
            configurationId,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId: nativeSource.id },
            credentialSources: [
              { sourceId: nativeSource.id },
              { sourceId: source.id, environment: "CALENDAR_TOKEN" },
            ],
          });
          const skill = await createDedicatedAgent("Calendar Skill", {
            plugins: pluginSelection(source.id),
          });
          for (const [candidate, environment] of [
            [direct, "CALENDAR_TOKEN"],
            [skill, "MICROSOFT_GRAPH_TOKEN"],
          ] as const) {
            const policy = (await deploy(candidate.id)).credentialDeployment;
            assert.ok(policy);
            assert.deepEqual(
              policy.networkAccessPolicy.allowed.filter((rule) => rule.host !== grant.host),
              [pluginRequest],
            );
            const binding = policy.bindings.find(({ sourceRef }) => sourceRef.id === source.id);
            assert.deepEqual(binding?.projection, { environment });
            assert.deepEqual(binding?.injectionPolicy, pluginBinding.injectionPolicy);
          }
          // Omitting methods delegates to the HTTP Skill, not to direct callers. The Skill
          // declares POST too, but the signing Client approved only GET and PUT.
          await setDestinations([moved, events]);
          assert.equal(await directCapable(), false);
          const delegated = (await deploy(skill.id)).credentialDeployment?.bindings.find(
            ({ sourceRef }) => sourceRef.id === source.id,
          );
          assert.deepEqual(
            delegated?.injectionPolicy.allowedRequests
              .map(({ requestPolicy }) => requestPolicy?.method)
              .sort(),
            ["GET", "PUT"],
          );
          // A rejected renewal leaves the usable token and the due schedule intact.
          await state.transact(({ oauthCredentials }) =>
            oauthCredentials.recordTokenSchedule(namespaceId, source.id, "due"),
          );
          // A broader token is no more usable than an unavailable issuer.
          grantedScope = scope + " admin";
          await owner.maintainAccessTokenSources(100);
          assert.notEqual(tokens.at(-1), original.credential);
          assert.equal((await resolveSource(source.ref)).version, original.version);
          grantedScope = scope;
          await owner.maintainAccessTokenSources(100);
          const renewed = await resolveSource(source.ref);
          assert.notEqual(renewed.version, original.version);
          assert.equal(renewed.credential, tokens.at(-1));
          assert.notEqual(renewed.credential, original.credential);
          assert.notEqual(initialAssertion, issuer.requests.at(-1)?.parameters.get("assertion"));
          // Losing the last shared route blocks new deployments, not the admitted revision.
          await setDestinations([moved]);
          assert.equal(await directCapable(), false);
          for (const { id } of [agent, direct, skill]) {
            await request("POST", `${base}/agents/${id}/deploy`, {}, 409);
          }
          const saved = await state.read((view) =>
            view.revisions.findRevision(namespaceId, agent.id, revision.id),
          );
          assert.deepEqual(saved?.credentialDeployment, revision.credentialDeployment);
          const published = JSON.stringify([client, source, revision]);
          for (const secret of [privateKey, ...tokens]) {
            assert.ok(!published.includes(JSON.stringify(secret)));
          }
        },
      );

      await t.test(
        "connected model providers preserve consent and route only inference across token renewal",
        async (scenario) => {
          const clientSecret = randomUUID();
          material.push(modelLogin.access, modelLogin.renewed, modelLogin.refresh, clientSecret);
          const host = "inference.example.test";
          const port = 8443;
          const client = await create("/credential-clients", {
            ...modelLogin.client,
            namespaceId,
            tokenEndpointAuthMethod: "client_secret_basic",
            clientSecret,
          });
          const destination = (path: string) => ({ host, port, path, methods: ["POST"] });
          const template = await create("/connection-templates", {
            ...modelLogin.template,
            destinations: [destination("/team/**")],
          });
          const start = await create(base + "/connections", {
            connectionTemplateId: template.id,
            oauthClientId: client.id,
          });
          const callback = modelLogin.authorize(
            start.authorizationUrl,
            template.current.oauthMetadata.redirectUri,
          );
          const result = await inject(
            "GET",
            callback.pathname + callback.search,
            undefined,
            nativeApp,
          );
          assert.equal(result.statusCode, 303, result.body);
          const redirect = new URL(String(result.headers.location), callback);
          const sourceId = redirect.searchParams.get("sourceId");
          assert.ok(sourceId, redirect.searchParams.get("connection") ?? "missing OAuth result");

          const keys = await createTemplate("Team keys", undefined, [
            post(host, port, "/team/responses"),
            post(host, port, "/other/responses"),
          ]);
          const apiKey = await createStaticSource("Team key", { connectionTemplateId: keys.id });
          const settings = {
            displayName: "Team Codex",
            protocol: "openai-responses",
            baseUrl: `https://${host}:${port}/team`,
            connectionTemplateIds: [template.id, keys.id],
            discovery: "all",
            models: [],
          };
          const provider = await create("/model-providers", settings);
          const lookup = { modelProviderId: provider.id, sourceId };
          const selection = {
            modelProviderId: provider.id,
            executionMode: "dedicated",
            harnessAuth: { method: "credential_source", sourceId },
          };
          const configuration = {
            kind: "agent",
            values: createHarnessConfiguration("codex", "gpt-5.4"),
          };
          const validate = (status: number, overrides: object = {}) =>
            request(
              "POST",
              base + "/agents/validate",
              { ...selection, configuration, ...overrides },
              status,
            );
          const inline = { harnessAuth: { method: "api_key" } };
          await validate(204, inline);
          await validate(409, { modelProviderId: undefined });

          let expected = modelLogin.access;
          const calls: string[] = [];
          scenario.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
            calls.push(url);
            assert.ok(new Headers(init.headers).get("authorization") === "Bearer " + expected);
            return Response.json({ data: [{ id: "gpt-5.4" }] });
          });
          const discover = (status: number) =>
            request("POST", base + "/agents/models", lookup, status);
          await discover(200);
          const saved = await create(base + "/configurations", configuration);
          const createAgent = (name: string, id: string) =>
            create(base + "/agents", {
              ...selection,
              harnessAuth: { method: "credential_source", sourceId: id },
              configurationId: saved.id,
              credentialSources: [{ sourceId: id }],
              name,
            });
          const agent = await createAgent("Connected Codex", sourceId);
          const keyed = await createAgent("Keyed Codex", apiKey.id);
          await request("PATCH", base + "/agents/" + agent.id, { modelProviderId: null }, 409);

          // The original grant permits the subtree. Narrow the current Template to
          // the exact POST, then prove no sibling or model-list GET enters the binding.
          const updateTemplate = (paths: string[]) =>
            request(
              "PATCH",
              "/connection-templates/" + template.id,
              { ...modelLogin.template, destinations: paths.map(destination) },
              200,
            );
          const route = "/team/responses";
          await updateTemplate([route]);
          const revision = await deploy(agent.id);
          assert.deepEqual(revision.credentialSources, [
            {
              ...sourceSnapshot(sourceId, template.id, 2),
              sourceType: "oauth2-refresh-token",
            },
          ]);
          const approved = modelRequest(ANY_EXECUTABLE, host, port, route);
          assert.deepEqual(revision.credentialDeployment?.bindings, [
            modelBinding(sourceId, "codex", approved),
          ]);
          assert.deepEqual(revision.credentialDeployment?.networkAccessPolicy.allowed, [approved]);

          await request("POST", `${base}/credential-sources/${sourceId}/rotate`, undefined, 200);
          expected = modelLogin.renewed;
          await discover(200);
          assert.deepEqual(calls, [settings.baseUrl + "/models", settings.baseUrl + "/models"]);

          // New destination approval cannot expand consent obtained before the edit.
          await updateTemplate(["/other/responses"]);
          await discover(409);
          await assertRefused(agent.id, {});
          // Losing OAuth approval cannot block a still-approved key or substitute it for the account.
          assert.deepEqual((await deploy(keyed.id)).credentialSources, [
            sourceSnapshot(apiKey.id, keys.id, 1),
          ]);
          await request(
            "PUT",
            "/model-providers/" + provider.id,
            {
              ...settings,
              baseUrl: `https://${host}:${port}/other`,
              connectionTemplateIds: [template.id],
              expectedSettingsFingerprint: provider.settingsFingerprint,
            },
            200,
          );
          // The key still approves the new route, but the provider no longer lists its Template.
          await request("POST", base + "/agents/models", { ...lookup, sourceId: apiKey.id }, 409);
          await validate(409, inline);
          await discover(409);
          await validate(409);
          await assertRefused(
            agent.id,
            {},
            "Reconnect the model account to approve this inference request.",
          );
          assert.equal(calls.length, 2);
        },
      );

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
            const other = await loadSelectedOpenShellAgentInstallation(race, {
              installation: structuredClone(installation),
              computeId: runtime.computeDriver.id,
              tokenServiceId: "occ",
              proxyId: "openshell-other-delivery",
              core,
              gatewayClient: nativeTransport.client,
            });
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
          const route = modelRequest(ANY_EXECUTABLE, "llm.example.test", 8443, "/v1/responses");
          assert.deepEqual(revision.credentialDeployment?.bindings, [
            modelBinding(source.id, "codex", route),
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

          // Exact private destinations remain usable outside the protected inventory.
          const privateHost = "model.tenant.svc.cluster.local";
          const privateTemplate = await createTemplate("Private Codex", namespaceId, [
            post(privateHost, 443, "/v1/responses"),
            post("192.168.57.12", 8443, "/v1/responses"),
            post("10.42.0.12", 8443, "/v1/responses"),
          ]);
          const privateSource = await createStaticSource("Private Codex key", {
            connectionTemplateId: privateTemplate.id,
          });
          const privateAgent = await createDedicatedAgent(`Private Codex ${randomUUID()}`, {
            configurationId: config.id,
            sourceId: privateSource.id,
          });
          // Even an explicit Template approval cannot override a cluster exclusion.
          const before = await deploymentEffects(privateSource.id, privateAgent);
          const denied = remember(
            await inject(
              "POST",
              `${base}/agents/${privateAgent.id}/deploy`,
              responses("https://10.42.0.12:8443/v1"),
              nativeApp,
            ),
          );
          assert.equal(denied.statusCode, 409, denied.body);
          assert.match(denied.json().error.message, /protected destination/);
          assert.deepEqual(await deploymentEffects(privateSource.id, privateAgent), before);

          const privateRevision = await deploy(
            privateAgent.id,
            responses(`https://${privateHost}/v1`),
          );
          const privateRoute = modelRequest(ANY_EXECUTABLE, privateHost, 443, "/v1/responses");
          assert.deepEqual(
            privateRevision.credentialDeployment?.bindings.map(
              ({ injectionPolicy }) => injectionPolicy,
            ),
            [
              {
                allowedRequests: [{ ...privateRoute, presentation: { header: "authorization" } }],
              },
            ],
          );
          assert.deepEqual(privateRevision.credentialDeployment?.networkAccessPolicy.allowed, [
            privateRoute,
          ]);

          // A numeric destination must match the Template as precisely as a Service name.
          const ipRevision = await deploy(
            privateAgent.id,
            responses("https://192.168.57.12:8443/v1"),
          );
          const ipRoute = modelRequest(ANY_EXECUTABLE, "192.168.57.12", 8443, "/v1/responses");
          assert.deepEqual(
            ipRevision.credentialDeployment?.bindings.map(({ injectionPolicy }) => injectionPolicy),
            [
              {
                allowedRequests: [{ ...ipRoute, presentation: { header: "authorization" } }],
              },
            ],
          );
          assert.deepEqual(ipRevision.credentialDeployment?.networkAccessPolicy.allowed, [ipRoute]);
          await assertRefused(privateAgent.id, responses("https://192.168.57.13:8443/v1"));
          await assertRefused(privateAgent.id, responses("https://192.168.57.12/v1"));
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
          assert.deepEqual(
            next.credentialDeployment?.bindings.map(({ injectionPolicy }) => injectionPolicy),
            [
              {
                allowedRequests: [
                  {
                    ...modelRequest(ANY_EXECUTABLE, "llm-v2.example.test", 8443, "/v1/responses"),
                    presentation: { header: "authorization" },
                  },
                ],
              },
            ],
          );
        },
      );

      await t.test(
        "OpenClaw uses Installation-wide approval for configured Completions and overridden Responses",
        async () => {
          const template = await createTemplate(
            "Shared custom OpenAI-compatible inference",
            undefined,
            [
              post("192.168.58.8", 9443, "/v1/responses"),
              post("model.tenant.svc.cluster.local", 8443, "/v1/chat/completions"),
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
                      baseUrl: "https://model.tenant.svc.cluster.local:8443/v1",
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
            modelBinding(
              source.id,
              "openai",
              modelRequest(
                ANY_EXECUTABLE,
                "model.tenant.svc.cluster.local",
                8443,
                "/v1/chat/completions",
              ),
            ),
          ]);

          const agentPath = `${base}/agents/${agent.id}`;
          await request("PATCH", agentPath, { configurationId }, 200);
          const override = responses("https://192.168.58.8:9443/v1");
          await assertRefused(agent.id, responses("https://192.168.58.8:8443/v1"));
          const overridden = await deploy(agent.id, override);
          assert.deepEqual(
            overridden.credentialDeployment?.bindings.map(({ injectionPolicy }) => injectionPolicy),
            [
              {
                allowedRequests: [
                  {
                    ...modelRequest(ANY_EXECUTABLE, "192.168.58.8", 9443, "/v1/responses"),
                    presentation: { header: "authorization" },
                  },
                ],
              },
            ],
          );

          const completionsOnly = await createTemplate("Completions only", namespaceId, [
            post("192.168.58.8", 9443, "/v1/chat/completions"),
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
            ["Invalid OAuth template static key", oauthTemplateId, 409],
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

    assert.equal(
      (await inject("DELETE", `/connection-templates/${oauthTemplateId}`)).statusCode,
      204,
    );
    await waitForAudit();
    for (const value of material) {
      assert.equal(metadata.rows[0].metadata.includes(value), false);
    }
    await assertNoStagedCredentialMaterial({
      pool,
      namespaceIds: scannedNamespaces,
      publicResponses,
      material,
      logs,
    });
  },
);
