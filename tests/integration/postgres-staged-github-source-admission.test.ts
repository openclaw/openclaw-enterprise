import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";

import type { V1ConfigMap } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { OAuthAccountTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
import { createOpenShellBackend } from "../../apps/controller/src/backends/openshell/backend.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { composeProduction } from "../helpers/password-hasher.ts";
import { prepareOccTokenServiceProviderCopy } from "../../apps/controller/src/drivers/credential-proxy/openshell/pushed-provider.ts";
import {
  narrowOpenShellRepositoryRoutes,
  openShellRepositoryDeploymentPolicy,
} from "../../apps/controller/src/drivers/credential-proxy/openshell/repository-policy.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import {
  bindGitHubApp,
  installTokenServiceDriver,
} from "../../apps/controller/src/composition/token-service.ts";
import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { compileOpenShellCredentialPolicy } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import type { OpenShellSandboxProviderStatus } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { stagedCredentialPolicies } from "../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import { validateStockRevision } from "../../apps/controller/src/drivers/sandbox/strands-box/model.ts";
import { refreshCodexOAuthGrant } from "../../apps/controller/src/drivers/token-service/codex-device-authorization.ts";
import { createGitHubAppSourceIssuer } from "../../apps/controller/src/connections/github-app-issuer.ts";
import { decodeGitHubAppSourceCredential } from "../../apps/controller/src/drivers/token-service/github-app-source.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import {
  ANY_EXECUTABLE,
  isNativeStagedRepositoryRevision,
  type AgentRevision,
  type ComputeAgentBinding,
  type ComputeRevisionContext,
  type CredentialDeploymentContext,
  type CredentialSource,
  type PrivateSecretStore,
} from "../../packages/contracts/src/index.ts";
import {
  ActivationPendingError,
  OpenClawController,
  PostgresPlatformState,
  ResourceStateConflictError,
} from "../../packages/occ/src/index.ts";
import { repositoryRemovalWorkKey } from "../../packages/occ/src/repository-withdrawal.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  createDedicatedDeployEnrollmentFixture,
  createDedicatedDeployKubernetesFixture,
} from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import { digest } from "../helpers/kubernetes-routed-scenarios.mjs";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import { startStockCredsd } from "../../deploy/runtime/strands-box/stock-credsd.mjs";
import {
  selection as boxSelection,
  credsdClient,
  credsdSocketPath,
} from "../fixtures/strands-box.ts";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";
import {
  createGitHubProtocol,
  fixtureAppId,
  fixtureInstallationId,
  fixtureRepository,
  fixtureRepositoryId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { fixtureRelease } from "../helpers/inspected-workspace-release.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, withPool } from "../helpers/postgres-database.mjs";
import { WITHDRAWAL_SOURCE_NOT_USED } from "../helpers/refusal-credential-admission.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { callbackGate, waitFor, within } from "../helpers/wait-for.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import { attachStagedBoxKubernetesHarness } from "./strands-box-staged-fixture.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

test(
  "Agent deployment enrolls one shared GitHub App Source and freezes each Agent's Repository grants",
  {
    skip: databaseUrl ? false : "Set OCC_TEST_DATABASE_URL to a migrated PostgreSQL fixture.",
  },
  openShellGitCase("configured"),
);

test(
  "Live GitHub policy keeps a two-repository reader and detaches its OpenShell Provider on removal",
  { skip: databaseUrl ? false : "Set OCC_TEST_DATABASE_URL to a migrated PostgreSQL fixture." },
  openShellGitCase("live"),
);

const deploymentPermissions = [
  { action: "deploy", resourceKind: "agent" },
  { action: "manage_policy", resourceKind: "agent" },
  { action: "read", resourceKind: "configuration" },
  { action: "read", resourceKind: "namespace" },
  { action: "read", resourceKind: "sandbox_policy" },
  { action: "update", resourceKind: "sandbox_policy" },
  { action: "operate", resourceKind: "credential_source" },
];
const liveDeploymentPermissions = [
  ...deploymentPermissions,
  { action: "read", resourceKind: "agent" },
  { action: "create", resourceKind: "credential_source" },
];

// All tests in this file share one disposable PostgreSQL database and its
// occ.controller_work queue. Retire each test's unfinished work on teardown so
// a later test's ControllerWorker never claims an earlier test's orphaned items.
async function settleNamespaceWork(namespaceIds: readonly string[]): Promise<void> {
  if (!databaseUrl || namespaceIds.length === 0) {
    return;
  }
  await withPool(
    databaseUrl,
    (cleanupPool) =>
      cleanupPool.query(
        `UPDATE occ.controller_work
         SET state = 'failed_permanent',
             completed_at = clock_timestamp(),
             reason_code = 'TEST_FIXTURE_CLEANUP',
             claim_token = NULL,
             lease_expires_at = NULL,
             updated_at = clock_timestamp()
         WHERE namespace_id = ANY($1::text[]) AND state IN ('queued', 'claimed')`,
        [namespaceIds],
      ),
    { max: 1 },
  );
}

type MemberFixture = Pick<
  Awaited<ReturnType<typeof createPostgresAgentApp>>,
  "app" | "pool" | "inject"
> & {
  namespaceId: string;
};

async function namespaceMember(
  { app, pool, inject, namespaceId }: MemberFixture,
  name: string,
  permissions: readonly { action: string; resourceKind: string }[],
) {
  const roleId = `role-${randomUUID()}`;
  await pool.query("INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)", [
    roleId,
    name,
    JSON.stringify(permissions),
  ]);
  const credentials = { email: `member-${randomUUID()}@example.test`, password: randomUUID() };
  const account = await inject("POST", "/api/auth/accounts", { ...credentials, name, roleId });
  assert.equal(account.statusCode, 201, account.body);
  const id: string = account.json().data.principalId;
  await pool.query(
    "INSERT INTO occ.iam_access_bindings (id,namespace_id,identity_subject_id,role_id) VALUES ($1,$2,$3,$4)",
    [`binding-${randomUUID()}`, namespaceId, id, roleId],
  );
  const session = await signInToControllerApp(app, credentials);
  return {
    id,
    headers: { host: new URL(session.origin).host, ...authenticatedHeaders(session) },
  };
}

async function deployWithTemporaryOperate(members: MemberFixture, agentId: string) {
  const { app, inject, namespaceId } = members;
  const base = `/namespaces/${namespaceId}`;
  const agentPath = `${base}/agents/${agentId}`;
  const { id, headers } = await namespaceMember(
    members,
    "Live deployer",
    liveDeploymentPermissions,
  );
  const operator = await inject(
    "POST",
    `${base}/iam/roles`,
    {
      name: "Temporary Agent operator",
      permissions: [{ action: "operate", resourceKind: "agent" }],
    },
    app,
  );
  assert.equal(operator.statusCode, 201, operator.body);
  const grant = await inject(
    "POST",
    `${base}/iam/access-bindings`,
    {
      subjectKind: "identity",
      subjectId: id,
      roleId: operator.json().data.id,
      resourceKind: "agent",
      resourceId: agentId,
    },
    app,
  );
  assert.equal(grant.statusCode, 201, grant.body);
  const deployed = await app.inject({
    method: "POST",
    url: `${agentPath}/deploy`,
    headers,
    payload: {},
  });
  assert.equal(deployed.statusCode, 202, deployed.body);
  return {
    id,
    deployed,
    async revoke() {
      const revoked = await inject(
        "DELETE",
        `${base}/iam/access-bindings/${grant.json().data.id}`,
        undefined,
        app,
      );
      assert.equal(revoked.statusCode, 204, revoked.body);
      const denied = await app.inject({ method: "POST", url: `${agentPath}/stop`, headers });
      assert.equal(denied.statusCode, 403, denied.body);
      assert.match(denied.json().error.message, /Agent operate/);
    },
  };
}

function openShellGitCase(mode: "configured" | "live") {
  return async (t: TestContext) => {
    assert.ok(databaseUrl);
    const commitProxy = await commitAckProxy(databaseUrl);
    const { controller, createApp, inject, principal, state, pool } = await createPostgresAgentApp(
      t,
      {
        label: "staged-repository-source-admission",
        transportDatabaseUrl: commitProxy.url,
        authSecret: "staged-repository-source-admission-secret",
        requestAudit: true,
        controllerOptions: {
          ...installationControllerOptions(undefined),
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
        },
        appOptions: {
          provisionAuthAccount: (
            ...args: Parameters<ReturnType<typeof createPostgresAuthAccountProvisioner>>
          ) => provision(...args),
        },
      },
    ).catch(async (cause: unknown) => {
      await commitProxy.close();
      throw cause;
    });
    // Keep the transport open until the fixture's PostgreSQL pool shuts down.
    t.after(() => commitProxy.close());
    const createdNamespaces: string[] = [];
    t.after(() => settleNamespaceWork(createdNamespaces));
    const provision = createPostgresAuthAccountProvisioner({
      state,
      installationId: controller.installation.id,
    });
    await controller.applyIAMConfiguration();
    const createdNamespace = await inject("POST", "/namespaces", {
      name: `Repository ${randomUUID()}`,
    });
    assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
    const namespaceId: string = createdNamespace.json().data.id;
    createdNamespaces.push(namespaceId);
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const otherNamespace = await inject("POST", "/namespaces", {
      name: `Other repository ${randomUUID()}`,
    });
    assert.equal(otherNamespace.statusCode, 201, otherNamespace.body);
    const otherNamespaceId: string = otherNamespace.json().data.id;
    createdNamespaces.push(otherNamespaceId);
    await controller.handleNamespaceLifecycle(principal.id, otherNamespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    const { core, driver } = useInstallationSecretDriver(controller);
    const store = driver.privateSecrets;
    assert.ok(store);

    const permissions = {
      metadata: "read",
      contents: "write",
      issues: "read",
      pull_requests: "write",
    };
    const repositories = [
      {
        repositoryRef: "first",
        repositoryId: fixtureRepositoryId,
        repository: fixtureRepository,
      },
      {
        repositoryRef: "second",
        repositoryId: "74",
        repository: "fixture/second",
      },
    ];
    const ungranted = {
      repositoryRef: "third",
      repositoryId: "75",
      repository: "fixture/third",
    };
    const registryRepositories = [...repositories, ungranted];
    const registryPath = join(await temporaryDirectory(t, "occ-git-registry-"), "registry.json");
    const backend = {
      id: "repository-admission-github",
      type: "github" as const,
      configuration: { registryPath },
      drivers: { repo: "repository-admission-policy" },
    };
    await writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        backendId: backend.id,
        providerInstanceId: "repository-admission-provider",
        appId: fixtureAppId,
        githubInstallationId: fixtureInstallationId,
        maximumDurationSeconds: 600,
        repositories: registryRepositories.map(({ repository, repositoryRef }) => ({
          repository: repository.split("/")[1]!.toUpperCase(),
          repositoryRef,
          namespaces: [namespaceId, otherNamespaceId].map((approvedNamespaceId) => ({
            namespaceId: approvedNamespaceId,
            profiles: ["github-repository"],
            nativeGit: "v1",
            permissions,
            ...(approvedNamespaceId === otherNamespaceId &&
              repositoryRef === "second" && { apiLimits: { pull_requests: "read" } }),
          })),
        })),
      }),
      { mode: 0o644 },
    );

    // Observe the controlled provider's actual signed TLS issuance, rather than returning an
    // invented Source credential. Both Agent admissions must reuse this single finite token.
    const clock = createControlledClock();
    const tls = await createTlsMaterial(t);
    let corruptedReply: "owner" | "id" | undefined = "owner";
    const github = createGitHubProtocol({
      clock,
      expectedRepositoryIds: repositories.map(({ repositoryId }) => repositoryId),
      allowRequestedSubset: true,
      additionalRepositories: [repositories[1]!],
      additionalPermissions: [
        { metadata: "read", contents: "read", issues: "read", pull_requests: "read" },
        { metadata: "read", contents: "write", issues: "write", pull_requests: "read" },
        { metadata: "read", contents: "write", issues: "write", pull_requests: "write" },
        { metadata: "read", contents: "write", issues: "write" },
        { metadata: "read", contents: "write", pull_requests: "write" },
        { metadata: "read", contents: "read" },
        { metadata: "read", contents: "write" },
      ],
      tokenResponse(packet) {
        if (corruptedReply === undefined) {
          return packet;
        }
        const [first, ...rest] = packet.repositories;
        assert.ok(first);
        return {
          ...packet,
          repositories: [
            corruptedReply === "owner"
              ? { ...first, full_name: first.full_name.replace(/^[^/]+/, "other-owner") }
              : { ...first, id: first.id + 10_000 },
            ...rest,
          ],
        };
      },
    });
    const apiOrigin = await listen(t, createServer(tls, github.handleRequest));

    const modelGrant = {
      id: "model",
      binary: OPEN_SHELL_CODEX_BINARIES[0]!,
      host: "chatgpt.com",
      ports: [{ from: 443, to: 443 }],
    };
    const metadataGrant = {
      id: "repository-metadata",
      binary: "/usr/bin/curl",
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
    };
    const metadataRequest = (repository: string) => ({
      binary: metadataGrant.binary,
      host: metadataGrant.host,
      ports: metadataGrant.ports,
      requestPolicy: { type: "http", method: "GET", path: `/repos/${repository}` },
    });
    const installation = {
      ...buildSandboxInstallation(),
      iam: defaultUsersIAM(),
      sandboxNetworkPolicyCeiling: [
        modelGrant,
        metadataGrant,
        {
          ...modelGrant,
          id: "openclaw-model",
          binary: "/usr/local/bin/node",
          host: "api.openai.com",
        },
      ],
      // The deployed selections exercise a qualified owner limit and a short-name limit.
      repositoryNetworkPolicyCeiling: registryRepositories.map(({ repository }, index) => ({
        repository: index === 1 ? repository.split("/")[1]!.toUpperCase() : repository,
        access: index === 2 ? ("read" as const) : ("write" as const),
      })),
      runtime: { nativeWorkerSupport: "custom-image" },
    };
    installation.drivers.compute.configuration.images = {
      ...installation.drivers.compute.configuration.images,
      gateway: fixtureRelease.gateway,
      agent: fixtureRelease.agent,
    };
    assert.equal(installation.drivers.compute.configuration.images.gateway, fixtureRelease.gateway);
    assert.equal(installation.drivers.compute.configuration.images.agent, fixtureRelease.agent);
    const sandboxConfiguration = installation.drivers.sandbox.configuration;
    sandboxConfiguration.integrationMode = "service";
    sandboxConfiguration.kubernetes.sandboxDataMount.mountPath = "/sandbox/oce/workspace";
    sandboxConfiguration.policy.networkPolicies[0]!.endpoints[0]!.host = "baseline.example.test";
    Object.assign(installation.drivers, {
      token_service: { id: "occ", configuration: {} },
    });
    installation.drivers.compute.id = controller.selectedDriver("compute").id;
    Reflect.deleteProperty(installation.drivers.compute.configuration.network, "gatewayClients");
    Object.assign(installation.drivers.compute.configuration.network, {
      pluginStatusProxySourceCidrs: ["127.0.0.1/32"],
    });
    Object.assign(installation.drivers.compute.configuration, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    const workspace = core.addNamespace(namespaceId);
    const limitedWorkspace = core.addNamespace(otherNamespaceId);
    for (const name of [workspace, limitedWorkspace]) {
      const namespaceObject = core.namespaces.get(name);
      assert.ok(namespaceObject);
      Object.assign(namespaceObject, { apiVersion: "v1", kind: "Namespace" });
    }
    let deliveryAttempts = 0;
    let failNextDelivery = true;
    let holdNextDelivery: (() => Promise<void>) | undefined;
    const observedCredentials: string[] = [];
    type AttachedRecipient = {
      sandboxId: string;
      sandboxName: string;
      loadedPolicy: Readonly<Record<string, unknown>>;
      effectivePolicy: Readonly<Record<string, unknown>>;
      admission: Record<string, string | number>;
      updateReceiptId?: string;
      serving: boolean;
      observationReads: number;
      policyReads: number;
    };
    const attachedRecipients = new Map<string, AttachedRecipient>();
    const gateway = workspaceGatewayClient([
      {
        id: "controlled-workspace",
        name: workspace,
        labels: {
          "app.kubernetes.io/managed-by": "openclaw-enterprise",
          "openclaw.dev/namespace-id": namespaceId,
        },
      },
      {
        id: "controlled-limited-workspace",
        name: limitedWorkspace,
        labels: {
          "app.kubernetes.io/managed-by": "openclaw-enterprise",
          "openclaw.dev/namespace-id": otherNamespaceId,
        },
      },
    ]);
    const detachReceipts = new Map<string, OpenShellSandboxProviderStatus>();
    const confirmedDetaches: string[] = [];
    const gatewayClient = {
      ...gateway,
      async getPolicyStatus({ sandbox }: { sandbox: string }) {
        const target = attachedRecipients.get(sandbox);
        assert.ok(target);
        const version = Number(target.admission.policy_version);
        return {
          state: "POLICY_STATUS_LOADED",
          version,
          activeVersion: version,
          policy: target.loadedPolicy,
        };
      },
      async updatePolicy({
        sandbox,
        policy,
      }: {
        sandbox: string;
        policy: Readonly<Record<string, unknown>>;
      }) {
        const target = attachedRecipients.get(sandbox);
        assert.ok(target);
        target.loadedPolicy = policy;
        target.effectivePolicy = effective(policy).policy;
        target.admission.policy_version = Number(target.admission.policy_version) + 1;
      },
      async detachSandboxProvider(ws: string, sandbox: string, name: string) {
        const current = gateway.sandboxes.get(sandbox);
        const provider = gateway.providers.get(name);
        assert.ok(current?.spec && current.id && provider?.id);
        const providers = current.spec.providers as string[];
        gateway.sandboxes.set(sandbox, {
          ...current,
          spec: { ...current.spec, providers: providers.filter((value) => value !== name) },
        });
        const receiptId = randomUUID();
        detachReceipts.set(receiptId, {
          state: "PROVIDER_READINESS_STATE_REVOKED",
          receipt: {
            kind: "PROVIDER_MUTATION_KIND_DETACH",
            receiptId,
            workspace: ws,
            provider: name,
            desired: {
              sandboxId: current.id,
              sandbox,
              attachmentEpoch: String(current.spec.provider_attachment_epoch),
              providerId: provider.id,
              providerResourceVersion: String(provider.resourceVersion),
              providerEnvRevision: "1",
              configRevision: "1",
              policyHash: "a".repeat(64),
            },
          },
        });
        return { detached: true, receiptId };
      },
      async getProviderProfile(_target: string | null, id: string) {
        const stored = gateway.profiles.get(id);
        if (stored?.profile) {
          const credential = stored.profile.credentials[0]!;
          return {
            ...stored,
            definition: {
              credentials: [
                {
                  name: credential.name,
                  env_vars: credential.envVars,
                  required: credential.required,
                  auth_style: credential.authStyle,
                  header_name: credential.headerName,
                  stable_placeholder: credential.stablePlaceholder,
                },
              ],
            },
          };
        }
        return stored;
      },
      async createProvider(request: Parameters<typeof gateway.createProvider>[0]) {
        const provider = {
          ...(await gateway.createProvider(request, t.signal)),
          id: randomUUID(),
          workspace: request.workspace,
          profileWorkspace: request.workspace,
        };
        gateway.providers.set(request.name, provider);
        return provider;
      },
      async listSandboxes(targetWorkspace: string) {
        return [...gateway.sandboxes.values()].filter(
          (sandbox) => sandbox.workspace === targetWorkspace,
        );
      },
      async getSandboxConfig(targetWorkspace: string, sandboxName: string) {
        assert.equal(targetWorkspace, workspace);
        const target = attachedRecipients.get(sandboxName);
        assert.ok(target);
        return {
          workspace,
          version: target.admission.policy_version,
          policy_hash: target.admission.policy_hash,
          configuration_admitted: true,
          policy: structuredClone(target.effectivePolicy),
        };
      },
      async getSandboxPolicyStatus(targetWorkspace: string, sandboxName: string) {
        assert.equal(targetWorkspace, workspace);
        const target = attachedRecipients.get(sandboxName);
        assert.ok(target);
        target.policyReads += 1;
        const version = target.admission.policy_version;
        return {
          active_version: version,
          revision: { status: "POLICY_STATUS_LOADED", version, policy: target.loadedPolicy },
        };
      },
      async getSandboxProviderStatus(
        targetWorkspace: string,
        sandboxName: string,
        name: string,
        _signal: AbortSignal,
        receiptId?: string,
      ): Promise<OpenShellSandboxProviderStatus> {
        assert.equal(targetWorkspace, workspace);
        const target = attachedRecipients.get(sandboxName);
        assert.ok(target);
        const detached = receiptId && detachReceipts.get(receiptId);
        if (detached) {
          confirmedDetaches.push(name);
          return detached;
        }
        const provider = gateway.providers.get(name);
        assert.ok(provider?.id && target.updateReceiptId);
        const sandbox = gateway.sandboxes.get(sandboxName);
        const attachmentEpoch = sandbox?.spec?.provider_attachment_epoch;
        assert.ok(typeof attachmentEpoch === "string" && sandbox?.mainProcessInstanceId);
        if (receiptId === undefined) {
          target.observationReads += 1;
        } else {
          assert.equal(receiptId, target.updateReceiptId);
        }
        const observedId = receiptId ?? randomUUID();
        const revision = {
          attachmentEpoch,
          providerEnvRevision: String(target.admission.provider_env_revision),
          configRevision: String(target.admission.config_revision),
          policyHash: String(target.admission.policy_hash),
        };
        const time = new Date().toISOString();
        return {
          state: target.serving
            ? "PROVIDER_READINESS_STATE_READY"
            : "PROVIDER_READINESS_STATE_WITHHELD",
          ...(target.serving
            ? { completedOperationId: observedId }
            : { reason: "PROVIDER_READINESS_REASON_CREDENTIALS_WITHHELD" }),
          receipt: {
            receiptId: observedId,
            kind: receiptId ? "PROVIDER_MUTATION_KIND_UPDATE" : "PROVIDER_MUTATION_KIND_OBSERVE",
            provider: name,
            workspace,
            desired: {
              ...revision,
              sandboxId: target.sandboxId,
              sandbox: sandboxName,
              providerId: provider.id,
              providerResourceVersion: provider.resourceVersion,
            },
          },
          ...(target.serving && {
            observed: {
              ...revision,
              sessionId: "attached-peer-supervisor",
              sequence: "1",
              credentialsInstalled: true,
              policyActive: true,
              launchEnvironmentInstalled: true,
              processInstanceId: sandbox.mainProcessInstanceId,
              reason: "",
            },
            networkInstanceId: sandbox.mainProcessInstanceId,
            observedTime: time,
            evaluatedTime: time,
          }),
        };
      },
      async updateProviderCredentialsConditionally(
        request: Parameters<typeof gateway.createProvider>[0],
        expectedVersion: string,
      ) {
        deliveryAttempts += 1;
        const provider = gateway.providers.get(request.name);
        assert.ok(provider);
        assert.equal(provider.resourceVersion, expectedVersion);
        assert.ok(request.credentials.GITHUB_TOKEN);
        observedCredentials.push(request.credentials.GITHUB_TOKEN);
        const holdDelivery = holdNextDelivery;
        holdNextDelivery = undefined;
        await holdDelivery?.();
        if (failNextDelivery) {
          failNextDelivery = false;
          throw new Error("Controlled OpenShell outage before the Provider update.");
        }
        assert.equal(gateway.providers.get(request.name)?.resourceVersion, expectedVersion);
        const updated = {
          ...provider,
          config: request.config ?? {},
          resourceVersion: String(Number(expectedVersion) + 1),
        };
        gateway.providers.set(request.name, updated);
        const mutationId = randomUUID();
        const targets = [...attachedRecipients.values()].filter((entry) => {
          const providers = gateway.sandboxes.get(entry.sandboxName)?.spec?.providers;
          return Array.isArray(providers) && providers.includes(request.name);
        });
        if (!targets.length) {
          return { ...updated, mutationId, targetReceipts: [] };
        }
        return {
          ...updated,
          mutationId,
          targetReceipts: targets.map((target) => {
            const receiptId = randomUUID();
            target.updateReceiptId = receiptId;
            target.admission.provider_env_revision = updated.resourceVersion;
            return {
              receipt_id: receiptId,
              mutation_id: mutationId,
              kind: "PROVIDER_MUTATION_KIND_UPDATE",
              workspace,
              provider: request.name,
              desired: {
                sandbox_id: target.sandboxId,
                sandbox: target.sandboxName,
                provider_id: provider.id,
                provider_resource_version: updated.resourceVersion,
              },
            };
          }),
        };
      },
    };
    // Startup must load the real policy registry without a legacy sender or private key file.
    const loadRuntime = async (selected: typeof installation = installation) => {
      const runtime = await loadInstallationFile(
        t,
        {
          ...selected,
          backend: [
            ...selected.backend,
            mode === "live" ? { ...backend, configuration: {} } : backend,
          ],
          repository: { id: backend.drivers.repo, configuration: { sessionDurationSeconds: 600 } },
        },
        {
          createOpenShellBackend: (definition) =>
            createOpenShellBackend(definition, { gatewayClient }),
        },
      );
      assert.ok(runtime);
      assert.ok(runtime.repositoryAdmission);
      assert.equal(Object.hasOwn(runtime.installation.drivers, "credential_gateway"), false);
      Reflect.set(
        runtime.computeDriver,
        "apiClients",
        Promise.resolve({
          core,
          apps: {
            async listNamespacedDeployment() {
              return { items: [] };
            },
          },
        }),
      );
      return runtime;
    };
    if (mode === "live") {
      Reflect.deleteProperty(installation, "repositoryNetworkPolicyCeiling");
    }
    const runtime = await loadRuntime();
    const delivery = credentialSourceDeliveryBinding(runtime);
    assert.ok(delivery);
    let admissionTime: Date | undefined;
    const nativeController = OpenClawController.forInstallation(
      controller.installation,
      {
        state,
        ...installationControllerOptions(runtime.installation, runtime.repositoryRegistry),
        credentialSourceDelivery: delivery,
        namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
        backends: runtime.installation.backend,
        now: () => admissionTime ?? new Date(),
      },
      runtime.repositoryAdmission,
    );
    for (const capability of ["iam", "configuration", "secret"] as const) {
      const selected = controller.selectedDriver(capability);
      nativeController.registerDriver(selected);
      nativeController.selectDriver(capability, selected.id);
    }
    function effective(loadedPolicy: Readonly<Record<string, unknown>>) {
      const effectivePolicy = structuredClone(loadedPolicy);
      const endpoints = Object.values(asRecord(effectivePolicy.network_policies) ?? {})
        .flatMap((rule) => {
          const endpoints = asRecord(rule)?.endpoints;
          return Array.isArray(endpoints) ? endpoints : [];
        })
        .map(asRecord);
      for (const endpoint of endpoints) {
        if (endpoint?.credential_binding) {
          endpoint.provider_credentialed = true;
        }
      }
      return { policy: effectivePolicy, endpoints };
    }
    async function attachRecipient(
      revision: Readonly<AgentRevision>,
      owner: OCCTokenServiceDriver,
      tokenServiceInstanceId: string,
      providerName: string,
    ) {
      const compute = runtime.computeDriver;
      assert.ok(compute instanceof KubernetesComputeDriver);
      const recipientNamespace = await state.read((view) =>
        view.namespaces.findNamespace(namespaceId),
      );
      assert.ok(recipientNamespace);
      const placedRecipient = await compute.resolveSandboxNamespace(recipientNamespace);
      assert.ok(placedRecipient && placedRecipient.name === workspace);
      const sandboxName = runtime.sandboxDriver?.harnessResource?.({
        namespace: placedRecipient,
        revision: revision,
      })?.resourceName;
      assert.ok(sandboxName);
      const recipientDeployment = revision.credentialDeployment;
      const recipientBindings = recipientDeployment?.bindings;
      const modelBinding = recipientBindings?.find(({ consumer }) => consumer.kind === "model");
      assert.ok(recipientDeployment && modelBinding);
      const modelDelivery = await prepareOccTokenServiceProviderCopy({
        client: gatewayClient,
        workspace,
        namespaceId,
        binding: modelBinding,
        requireCurrentVersion: true,
        resolveCredential: () =>
          owner.resolveCredential(
            { tokenServiceInstanceId, sourceRef: modelBinding.sourceRef },
            t.signal,
          ),
        signal: t.signal,
      });
      const routes = narrowOpenShellRepositoryRoutes(
        revision,
        compileOpenShellCredentialPolicy(recipientDeployment, undefined, false).credentialRoutes,
      );
      const { idle: baseline, combined: loadedPolicy } = openShellRepositoryDeploymentPolicy(
        revision,
        { version: 1, network_policies: revision.sandboxPolicy?.defaults },
        routes,
      );
      const { policy: effectivePolicy, endpoints } = effective(loadedPolicy);
      const gitEndpoint = endpoints.find(
        (endpoint) => asRecord(endpoint?.credential_binding)?.provider === providerName,
      );
      assert.ok(gitEndpoint);
      const target = {
        sandboxId: randomUUID(),
        sandboxName,
        loadedPolicy,
        effectivePolicy,
        admission: {
          policy_version: 1,
          policy_hash: "a".repeat(64),
          config_revision: "1",
          provider_env_revision: "1",
          state: 2,
        },
        serving: false,
        observationReads: 0,
        policyReads: 0,
      };
      attachedRecipients.set(sandboxName, target);
      gateway.sandboxes.set(sandboxName, {
        id: target.sandboxId,
        resourceVersion: "1",
        name: sandboxName,
        workspace,
        labels: {
          "app.kubernetes.io/managed-by": "openclaw-enterprise",
          "openclaw.dev/namespace": namespaceId,
          "openclaw.dev/agent": revision.agentId,
          "openclaw.dev/revision": revision.id,
        },
        annotations: {
          "openclaw.dev/configuration-id": revision.configurationId,
          "openclaw.dev/namespace-id": namespaceId,
          "openclaw.dev/agent-id": revision.agentId,
          "openclaw.dev/revision-id": revision.id,
        },
        spec: {
          policy: baseline,
          provider_attachment_epoch: randomUUID(),
          providers: [modelDelivery.name, providerName],
        },
        serviceUrls: {},
        phase: "SANDBOX_PHASE_READY",
        configurationActivated: true,
        configurationAdmission: target.admission,
        mainProcessInstanceId: randomUUID(),
      });

      return { placedRecipient, sandboxName, modelDelivery, gitEndpoint, target };
    }
    function createModel(owner: OCCTokenServiceDriver) {
      // The provider grant is synthetic; custody and the Agent admission path are real.
      return owner.createSource(
        {
          type: "oauth2-refresh-token",
          namespaceId,
          name: "Codex account",
          consent: {
            kind: "builtin_codex",
            ownerPrincipalId: principal.id,
            account: {
              accountId: "fixture-model-account",
              planType: "plus",
              isFedramp: false,
            },
          },
          grant: {
            accessToken: randomUUID(),
            refreshToken: randomUUID(),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
            requestedScopes: ["openid"],
            grantedScopes: ["openid"],
          },
        },
        t.signal,
      );
    }
    async function checkLostRegistrationReply(
      app: MemberFixture["app"],
      owner: OCCTokenServiceDriver,
      headers: Awaited<ReturnType<typeof namespaceMember>>["headers"],
      input: { clientId: string; installationId?: string; repositoryRefs: readonly string[] },
    ) {
      await t.test(
        "a lost GitHub Source commit reply does not invite a second mint",
        async (subtest) => {
          const name = "GitHub Source with lost commit reply";
          const minted = github.issuesOfTokens.length;
          const issuerStart = github.trace.length;
          const createSecret = core.createNamespacedSecret.bind(core);
          subtest.mock.method(
            core,
            "createNamespacedSecret",
            async (request: Parameters<typeof createSecret>[0]) => {
              const stored = await createSecret(request);
              commitProxy.arm();
              return stored;
            },
            { times: 1 },
          );
          const url = `${base}/credential-sources`;
          const result = await app.inject({
            method: "POST",
            url,
            headers,
            payload: { ...input, type: "github-app-installation", name },
          });
          assert.equal(result.statusCode, 503, result.body);
          assert.equal(commitProxy.observedCommit, true);
          const issued = github.issuesOfTokens.slice(minted);
          const revoked = github.trace
            .slice(issuerStart)
            .filter(({ method }) => method === "DELETE")
            .map(({ tokenIndex }) => tokenIndex);
          if (mode === "live") {
            // Discovery must revoke its temporary token even though publication later
            // loses the commit reply. Revoking the Source token would break custody.
            assert.equal(issued.length, 2);
            const [review, enrollment] = issued;
            assert.ok(review && enrollment);
            assert.deepEqual(review.permissions, { metadata: "read" });
            assert.deepEqual(enrollment.repositoryIds, [Number(fixtureRepositoryId)]);
            assert.deepEqual(revoked, [review.index]);
            assert.equal(
              github.tokenState().find(({ index }) => index === review.index)?.revoked,
              true,
            );
          } else {
            assert.equal(issued.length, 1);
            assert.deepEqual(revoked, []);
          }
          const persisted = await state.read(async ({ credentialSources }) =>
            (await credentialSources.listCredentialSources(namespaceId)).filter(
              (source) => source.name === name,
            ),
          );
          assert.equal(persisted.length, 1, "the exact Source committed before the reply was lost");
          const [source] = persisted;
          assert.ok(
            source?.ownerCapability === "token_service" &&
              source.type === "github-app-installation",
          );
          const retained = await owner.resolveCredential(
            {
              sourceRef: { kind: "credential_source", namespaceId, id: source.id },
              tokenServiceInstanceId: nativeController.currentTokenServiceInstanceId(),
            },
            subtest.signal,
          );
          assert.ok(github.authorize(`Bearer ${retained.credential}`));
          assert.equal(github.authenticationAttempts.at(-1)?.tokenIndex, issued.at(-1)?.index);
          const [creatorList, operatorList] = await Promise.all([
            app.inject({ method: "GET", url, headers }),
            inject("GET", url, undefined, app),
          ]);
          assert.equal(creatorList.statusCode, 200, creatorList.body);
          assert.equal(operatorList.statusCode, 200, operatorList.body);
          const fromCreator = creatorList.json().data as { id: string }[];
          const fromOperator = operatorList.json().data as { id: string }[];
          assert.ok(!fromCreator.some((entry) => entry.id === source.id));
          assert.ok(fromOperator.some((entry) => entry.id === source.id));
          assert.equal(
            result.json().error.message,
            "The GitHub App Source may already exist. If it is missing from your list, ask a Namespace operator with access to read it before retrying.",
          );
        },
      );
    }

    if (mode === "live") {
      corruptedReply = undefined;
      failNextDelivery = false;
      const compute = runtime.computeDriver;
      const sandbox = runtime.sandboxDriver;
      assert.ok(compute instanceof KubernetesComputeDriver && sandbox);
      nativeController.registerDriver(compute);
      nativeController.selectDriver("compute", compute.id);
      installSelectedSandboxDrivers(nativeController, runtime);
      await seedTokenServiceStoreIdentity(pool, store, controller.installation.id, driver.id);
      const drivers = withInstallationSecret(runtime, driver);
      const githubAppIssuerOptions = { apiOrigin, ca: tls.ca, clock };
      const owner = await installTokenServiceDriver(nativeController, drivers, state, {
        githubAppIssuerOptions,
      });
      assert.ok(owner instanceof OCCTokenServiceDriver);
      const app = createApp(nativeController);
      const request = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, body?: unknown) =>
        inject(method, url, body, app);
      const credentials = {
        appId: fixtureAppId,
        privateKey: github.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      };
      const preview = await request("POST", "/credential-clients/github-app/preview", credentials);
      assert.equal(preview.statusCode, 200, preview.body);
      const registered = await request("POST", "/credential-clients", {
        ...credentials,
        kind: "github-app",
        displayName: "Two-repository reader",
        registrationId: randomUUID(),
        installations: preview.json().data.installations,
      });
      assert.equal(registered.statusCode, 201, registered.body);
      const clientId: string = registered.json().data.id;
      const path = `/credential-clients/${clientId}/github-app/installations/${fixtureInstallationId}/repositories`;
      const setLimit = async (access: "read" | null) => {
        const saved = await request("GET", path + "?savedOnly=true");
        assert.equal(saved.statusCode, 200, saved.body);
        const { repository, repositoryId } = repositories[1]!;
        const result = await request("PUT", path, {
          version: saved.json().data.version,
          installationLimits: [{ repository, repositoryId, access }],
        });
        assert.equal(result.statusCode, 200, result.body);
      };
      const change = async (
        first: "read" | "write",
        publish: "second" | "both" | "none" = "second",
      ) => {
        const listed = await request("GET", path);
        assert.equal(listed.statusCode, 200, listed.body);
        const changed = await request("PUT", path, {
          version: listed.json().data.version,
          changes: repositories.map(({ repository, repositoryId }, index) => ({
            repository,
            repositoryId,
            namespaces: [
              {
                namespaceId,
                access: index === 0 ? first : "write",
                // Only one repository permits opening pull requests. The shared token
                // can grant Read on both, but cannot grant PR Write on just one.
                ...((publish === "both" || (publish === "second" && index === 1)) && {
                  apiLimits: { pull_requests: "write" },
                }),
              },
            ],
          })),
        });
        assert.equal(changed.statusCode, 200, changed.body);
      };
      await change("write");
      const pair = { githubAppClientId: clientId, githubInstallationId: fixtureInstallationId };
      const offered = async () => {
        const response = await request(
          "GET",
          `${base}/agents/repository-options?${new URLSearchParams(pair)}`,
        );
        assert.equal(response.statusCode, 200, response.body);
        const options: readonly {
          repositoryRef: string;
          githubSelection: { repository: string; review: string };
        }[] = response.json().data;
        assert.equal(options.length, 2);
        return (access: readonly ("read" | "write")[]) => ({
          ...pair,
          defaultProfile: "github-repository",
          repositories: options.map(({ repositoryRef, githubSelection }, index) => ({
            repositoryRef,
            repository: githubSelection.repository,
            review: githubSelection.review,
            access: access[index],
          })),
        });
      };
      const selection = await offered();
      const model = await createModel(owner);
      const config = await request("POST", `${base}/configurations`, {
        kind: "agent",
        values: createHarnessConfiguration("codex", "fixture"),
      });
      assert.equal(config.statusCode, 201, config.body);
      const create = (repositoryAccess: ReturnType<typeof selection>) =>
        request("POST", `${base}/agents`, {
          name: `Live reader ${randomUUID()}`,
          configurationId: config.json().data.id,
          executionMode: "dedicated",
          harnessAuth: { method: "credential_source", sourceId: model.id },
          credentialSources: [{ sourceId: model.id }],
          repositoryAccess,
        });
      for (const access of [
        ["read", "write"],
        ["write", "write"],
      ] as const) {
        const denied = await create(selection(access));
        assert.equal(denied.statusCode, 409, denied.body);
      }
      const read = selection(["read", "read"]);
      // An editor can select the second repository first. Admission uses canonical names.
      read.repositories.reverse();
      const created = await create(read);
      assert.equal(created.statusCode, 201, created.body);
      const agentId: string = created.json().data.id;
      const agentPath = `${base}/agents/${agentId}`;
      const members = { app, pool, inject, namespaceId };
      const deployer = await deployWithTemporaryOperate(members, agentId);
      const revisionId: string = deployer.deployed.json().data.id;
      const revision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, agentId, revisionId),
      );
      const binding = revision?.credentialDeployment?.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      );
      assert.ok(revision && binding);
      const expectedReads = repositories
        .flatMap(({ repository, repositoryId }) =>
          ["issues", "pulls"].flatMap((family) => [
            `/repos/${repository.toLowerCase()}/${family}/**`,
            `/repositories/${repositoryId}/${family}/**`,
          ]),
        )
        .sort();
      const apiRequests = revision
        .credentialDeployment!.injectionPolicies.find((r) => r.bindingRef === "repository")!
        .allowedRequests.filter((r) => r.host === "api.github.com");
      assert.deepEqual(apiRequests.map((r) => r.requestPolicy?.path).sort(), expectedReads);
      assert.ok(
        apiRequests.every(
          (r) =>
            r.requestPolicy?.method === "GET" &&
            r.binary === "/**" &&
            r.presentation.header === "authorization",
        ),
      );
      // Keep the Source and its four routes per repository fixed. Change only the bound Client.
      const insertWithClient = async (provider: string) => {
        const db = await pool.connect();
        try {
          await db.query("BEGIN");
          const inserted = await db.query(
            `INSERT INTO occ.agent_revisions
               (id, namespace_id, agent_id, revision_number, admitted_spec, admitted_at, backend_id, gateway_managed_mode)
             SELECT $1, namespace_id, agent_id, revision_number + 1,
                    jsonb_set(admitted_spec, '{repository_credentials,bindings,0,grant,providerInstanceId}', to_jsonb($3::text), false),
                    admitted_at, backend_id, gateway_managed_mode
             FROM occ.agent_revisions WHERE id = $2`,
            ["rev_" + randomUUID(), revisionId, provider],
          );
          assert.equal(inserted.rowCount, 1);
          await db.query("SET CONSTRAINTS ALL IMMEDIATE");
        } finally {
          await db.query("ROLLBACK");
          db.release();
        }
      };
      assert.equal(revision.repositoryCredentials?.bindings[0]?.grant.providerInstanceId, clientId);
      await insertWithClient(clientId);
      await assert.rejects(insertWithClient("other"), { code: "23514" });
      const source = {
        sourceRef: binding.sourceRef,
        tokenServiceInstanceId: nativeController.currentTokenServiceInstanceId(),
      };
      // The workload and Gateway transports are controlled. Use normal Worker
      // activation and the real Kubernetes Compute and OpenShell Proxy withdrawal.
      t.mock.method(compute, "preflight", async () => ({ warnings: [] }));
      t.mock.method(compute, "prepareRevision", async (candidate: Readonly<AgentRevision>) => ({
        namespaceId,
        agentId: candidate.agentId,
        revisionId: candidate.id,
        ready: true,
      }));
      t.mock.method(compute, "observeRevision", async () => ({ state: "running" as const }));
      t.mock.method(compute, "activateRevision", async () => {});
      const run = async (key: string) => {
        const worker = createControllerWorker({
          pool: new pg.Pool({ connectionString: databaseUrl }),
          drivers,
          githubAppIssuerOptions,
          pollIntervalMs: 15,
          maxAttempts: 2,
          emit() {},
        });
        try {
          await worker.start();
          return await waitFor(key, async () => {
            const work = await state.read((view) => view.operations.findWork(key));
            assert.notEqual(work?.state, "failed_permanent", work?.reasonCode ?? key);
            return work?.state === "succeeded" ? work : undefined;
          });
        } finally {
          await worker.stop();
        }
      };
      await run(`agent_revision:${revisionId}:reconcile`);
      // Another serving Agent shares the installation but needs only the second repository.
      const surviving = repositories[1]!;
      const peer = await create({
        ...read,
        repositories: read.repositories.filter(
          ({ repositoryRef }) => repositoryRef === surviving.repositoryId,
        ),
      });
      assert.equal(peer.statusCode, 201, peer.body);
      const peerId: string = peer.json().data.id;
      const other = await request("POST", `${base}/agents/${peerId}/deploy`, {});
      assert.equal(other.statusCode, 202, other.body);
      const peerRevisionId: string = other.json().data.id;
      await run(`agent_revision:${peerRevisionId}:reconcile`);
      const peerRevision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, peerId, peerRevisionId),
      );
      const peerBinding = peerRevision?.credentialDeployment?.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      );
      assert.ok(peerBinding);
      // A new Write draft cannot widen or retire the deployed Read token. The
      // reader still fits when one Namespace limit subsequently returns to Read.
      await change("write", "none");
      const writable = await offered();
      const wider = await request("PATCH", `${base}/agents/${agentId}`, {
        configurationId: config.json().data.id,
        repositoryAccess: writable(["write", "write"]),
      });
      assert.equal(wider.statusCode, 200, wider.body);
      await change("read");
      const rotate = () =>
        request("POST", `${base}/credential-sources/${binding.sourceRef.id}/rotate`);
      const renewed = await rotate();
      assert.equal(renewed.statusCode, 200, renewed.body);
      assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
        metadata: "read",
        contents: "read",
        issues: "read",
        pull_requests: "read",
      });
      // A new Installation cap on the second repository still permits both
      // exact Read revisions, including renewal after the first loses access.
      await setLimit("read");
      const provider = await prepareOccTokenServiceProviderCopy({
        client: gatewayClient,
        workspace,
        namespaceId,
        binding,
        requireCurrentVersion: true,
        resolveCredential: () => owner.resolveCredential(source, t.signal),
        signal: t.signal,
      });
      const { target, modelDelivery, sandboxName } = await attachRecipient(
        revision,
        owner,
        source.tokenServiceInstanceId,
        provider.name,
      );
      target.serving = true;
      // Resume with the exact target retained by normal Kubernetes preparation.
      const k8s = createDedicatedDeployKubernetesFixture(
        {
          namespace: workspace,
          gatewayName: `gateway-${digest(agentId)}`,
          state: createDedicatedDeployEnrollmentFixture().state,
          revision,
          sandboxDriver: sandbox,
          clock: undefined,
        },
        (save) =>
          save({
            ...compute["gatewayNamespaceManifest"]({ namespaceId }),
            status: { phase: "Active" },
          }),
      );
      const savedClients = Reflect.get(compute, "apiClients");
      Reflect.set(compute, "apiClients", Promise.resolve(k8s.clients));
      await compute["credentialDeploymentTarget"](
        revision,
        { name: workspace, plane: "control" },
        target.sandboxId,
      );
      // Neither actor may stop the Agent. Discovery must still record confirmed
      // loss and the Worker must enforce it under the original deployment identity.
      await deployer.revoke();
      const editor = await namespaceMember(members, "Repository editor", [
        { action: "read", resourceKind: "namespace" },
        { action: "read", resourceKind: "agent" },
        { action: "update", resourceKind: "agent" },
      ]);
      const denied = await app.inject({
        method: "POST",
        url: `${agentPath}/stop`,
        headers: editor.headers,
      });
      assert.equal(denied.statusCode, 403, denied.body);
      assert.match(denied.json().error.message, /Agent operate/);
      const key = repositoryRemovalWorkKey(revisionId);
      assert.equal(await state.read((view) => view.operations.findWork(key)), undefined);
      github.setRepositories([surviving]);
      const observed = await app.inject({
        method: "GET",
        url: `${agentPath}/repository-options?${new URLSearchParams(pair)}`,
        headers: editor.headers,
      });
      assert.equal(observed.statusCode, 409, observed.body);
      assert.equal(observed.json().error.code, "RESOURCE_CONFLICT");
      const discovery = await pool.query(
        `SELECT outcome FROM occ.audit_events WHERE actor_id=$1 AND details->>'credentialClientId'=$2
          AND action='openclaw.credential_clients.github_app.discover'`,
        [editor.id, clientId],
      );
      assert.deepEqual(discovery.rows, [{ outcome: "success" }]);
      assert.equal(
        (await state.read((view) => view.operations.findWork(key)))?.actorId,
        deployer.id,
      );
      assert.equal(
        await state.read((view) =>
          view.operations.findWork(repositoryRemovalWorkKey(peerRevisionId)),
        ),
        undefined,
      );
      const preserved = await request(
        "POST",
        `${base}/credential-sources/${peerBinding.sourceRef.id}/rotate`,
      );
      assert.equal(preserved.statusCode, 200, preserved.body);
      assert.deepEqual(github.issuesOfTokens.at(-1)?.repositoryIds, [
        Number(surviving.repositoryId),
      ]);
      // Reapproval cannot revive the withdrawn revision while cleanup is queued.
      github.setRepositories(repositories);
      await setLimit(null);
      await change("write");
      const blocked = await rotate();
      assert.equal(blocked.statusCode, 503, blocked.body);
      assert.equal(deliveryAttempts, 0);
      const removed = await run(key);
      assert.equal(removed.reasonCode, "REPOSITORY_ACCESS_WITHDRAWN");
      assert.deepEqual(confirmedDetaches, [provider.name]);
      const remaining = effective(target.loadedPolicy).endpoints.map(
        (endpoint) => asRecord(endpoint?.credential_binding)?.provider,
      );
      assert.ok(!remaining.includes(provider.name));
      assert.deepEqual(gateway.sandboxes.get(sandboxName)?.spec?.providers, [modelDelivery.name]);
      assert.ok(!gateway.providers.has(provider.name));
      assert.equal(
        (await state.read((view) => view.agents.findAgent(namespaceId, peerId)))?.activeRevisionId,
        peerRevisionId,
      );
      const creator = await namespaceMember(members, "Live Source creator", [
        { action: "read", resourceKind: "namespace" },
        { action: "create", resourceKind: "credential_source" },
      ]);
      await checkLostRegistrationReply(app, owner, creator.headers, {
        clientId,
        installationId: fixtureInstallationId,
        repositoryRefs: [fixtureRepositoryId],
      });
      Reflect.set(compute, "apiClients", savedClients);
      // A Write deployment without PR publication keeps issue creation and issue/PR reads.
      await change("write", "none");
      const limitedWriter = await create((await offered())(["write", "write"]));
      assert.equal(limitedWriter.statusCode, 201, limitedWriter.body);
      const limitedDeploy = await request(
        "POST",
        base + "/agents/" + limitedWriter.json().data.id + "/deploy",
        {},
      );
      assert.equal(limitedDeploy.statusCode, 202, limitedDeploy.body);
      assert.deepEqual(github.issuesOfTokens.at(-1)!.permissions, {
        metadata: "read",
        contents: "write",
        issues: "write",
        pull_requests: "read",
      });
      await change("write", "both");
      const options = await offered();
      // A single token cannot combine Git Write with a Read sibling on the live path.
      const before = github.issuesOfTokens.length;
      const mixed = await create(options(["write", "read"]));
      assert.equal(mixed.statusCode, 409, mixed.body);
      assert.match(mixed.json().error.message, /same Git access/);
      const discoveryTokens = github.issuesOfTokens.slice(before);
      assert.deepEqual(
        discoveryTokens.map((t) => t.permissions),
        [{ metadata: "read" }],
      );
      assert.ok(github.tokenState().find((t) => t.index === discoveryTokens[0]!.index)?.revoked);
      const writer = await create(options(["write", "write"]));
      assert.equal(writer.statusCode, 201, writer.body);
      const id = writer.json().data.id;
      const result = await request("POST", base + "/agents/" + id + "/deploy", {});
      assert.equal(result.statusCode, 202, result.body);
      const rev = await state.read((v) =>
        v.revisions.findRevision(namespaceId, id, result.json().data.id),
      );
      assert.ok(rev?.credentialDeployment && rev.sandboxPolicy);
      const routes = narrowOpenShellRepositoryRoutes(
        rev,
        compileOpenShellCredentialPolicy(rev.credentialDeployment, rev.sandboxPolicy.defaults)
          .credentialRoutes,
      );
      const ids = repositories.map((r) => r.repositoryId);
      const issued = github.issuesOfTokens.at(-1)!;
      assert.deepEqual(
        issued.repositoryIds,
        ids.map(Number).sort((a, b) => a - b),
      );
      assert.equal(issued.permissions.issues, "write");
      assert.deepEqual(
        routes
          .filter((r) => r.host === "api.github.com" && r.binary === "/**")
          .map((r) => r.path)
          .sort(),
        [
          ...repositories.map((r) => `/repos/${r.repository.toLowerCase()}/issues`),
          ...expectedReads,
        ].sort(),
      );
      assert.equal(issued.permissions.pull_requests, "write");
      assert.deepEqual(
        routes
          .filter((r) => r.host === "api.github.com" && r.binary === "/usr/local/bin/gh")
          .map((r) => r.path)
          .sort(),
        repositories.map((r) => `/repos/${r.repository.toLowerCase()}/pulls`).sort(),
      );
      // Cross-repository tampering on issue create or read routes fails the DB check.
      for (const [fromPath, toPath] of [
        [`/repos/${repositories[0]!.repository.toLowerCase()}/issues`, "/repos/evil/other/issues"],
        [
          `/repositories/${repositories[0]!.repositoryId}/pulls/**`,
          "/repositories/999999/pulls/**",
        ],
      ]) {
        await assert.rejects(
          pool.query(
            `INSERT INTO occ.agent_revisions
          (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
          SELECT $1,namespace_id,agent_id,revision_number+1,
            replace(admitted_spec::text, $3, $4)::jsonb,
            admitted_at,backend_id,gateway_managed_mode
          FROM occ.agent_revisions WHERE id=$2`,
            ["rev_" + randomUUID(), rev.id, fromPath, toPath],
          ),
          { code: "23514" },
        );
      }
      assert.equal(
        await state.read((v) => v.operations.findWork(repositoryRemovalWorkKey(rev.id))),
        undefined,
      );
      github.installations[0]!.permissions.issues = "read";
      const refreshed = await request(
        "GET",
        "/credential-clients/" + clientId + "/github-app/installations",
      );
      assert.equal(refreshed.statusCode, 200, refreshed.body);
      assert.ok(await state.read((v) => v.operations.findWork(repositoryRemovalWorkKey(rev.id))));
      // The application role cannot persist the old issue grant after the App loses Issues write.
      await assert.rejects(
        pool.query(
          `INSERT INTO occ.agent_revisions
        (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
        SELECT $1,namespace_id,agent_id,revision_number+1,admitted_spec,admitted_at,backend_id,gateway_managed_mode
        FROM occ.agent_revisions WHERE id=$2`,
          ["rev_" + randomUUID(), rev.id],
        ),
        { code: "23514", message: "Issue creation requires current approval for every repository" },
      );
      const refreshedReader = await request(
        "POST",
        `${base}/credential-sources/${peerBinding.sourceRef.id}/rotate`,
      );
      assert.equal(refreshedReader.statusCode, 200, refreshedReader.body);
      assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
        metadata: "read",
        contents: "read",
        issues: "read",
        pull_requests: "read",
      });
      const staleReader = await create(options(["read", "read"]));
      assert.equal(staleReader.statusCode, 409, staleReader.body);
      const stale = await create(options(["write", "write"]));
      assert.equal(stale.statusCode, 409, stale.body);
      assert.equal(
        await state.read((v) => v.operations.findWork(repositoryRemovalWorkKey(peerRevisionId))),
        undefined,
      );
      // Removing Issues read fences the shared reader and falls back to Git-only on new deploys.
      Reflect.deleteProperty(github.installations[0]!.permissions, "issues");
      const status = await request(
        "GET",
        "/credential-clients/" + clientId + "/github-app/installations",
      );
      assert.equal(status.statusCode, 200, status.body);
      assert.ok(
        await state.read((v) => v.operations.findWork(repositoryRemovalWorkKey(peerRevisionId))),
      );
      const revokedRotate = await request(
        "POST",
        `${base}/credential-sources/${peerBinding.sourceRef.id}/rotate`,
      );
      assert.equal(revokedRotate.statusCode, 409, revokedRotate.body);
      assert.equal(
        revokedRotate.json().error.message,
        "The GitHub App Source scope is no longer approved.",
      );
      await assert.rejects(
        pool.query(
          `INSERT INTO occ.agent_revisions
        (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
        SELECT $1,namespace_id,agent_id,revision_number+1,admitted_spec,admitted_at,backend_id,gateway_managed_mode
        FROM occ.agent_revisions WHERE id=$2`,
          ["rev_" + randomUUID(), peerRevisionId],
        ),
        { code: "23514" },
      );
      const fresh = await create((await offered())(["read", "read"]));
      assert.equal(fresh.statusCode, 201, fresh.body);
      const freshAgent = fresh.json().data.id;
      const deployed = await request("POST", base + "/agents/" + freshAgent + "/deploy", {});
      assert.equal(deployed.statusCode, 202, deployed.body);
      const active = await state.read((v) =>
        v.revisions.findRevision(namespaceId, freshAgent, deployed.json().data.id),
      );
      const api = active!
        .credentialDeployment!.injectionPolicies.find((p) => p.bindingRef === "repository")!
        .allowedRequests.filter((r) => r.host === "api.github.com");
      assert.deepEqual(api, []);
      assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
        metadata: "read",
        contents: "read",
      });
      return;
    }
    assert.ok(runtime.repositoryRegistry);
    const selectedTokenService = runtime.installation.drivers.token_service;
    assert.ok(selectedTokenService);
    const storeIdentity = randomUUID();
    const instanceId = await nativeController.activateTokenServiceInstance(
      selectedTokenService.id,
      storeIdentity,
    );
    const githubApp = {
      registry: runtime.repositoryRegistry,
      repositoryNetworkPolicyCeiling: runtime.installation.repositoryNetworkPolicyCeiling ?? [],
    };
    const owner = new OCCTokenServiceDriver(
      selectedTokenService.id,
      controller.installation.id,
      store,
      instanceId,
      state,
      undefined,
      new OAuthAccountTokens(
        state,
        driver.privateSecrets,
        nativeController.resolveConnectionClient.bind(nativeController),
        refreshCodexOAuthGrant,
      ),
      { apiOrigin, ca: tls.ca, clock },
      githubApp,
    );
    nativeController.registerDriver(owner);
    nativeController.selectDriver("token_service", owner.id);
    bindGitHubApp(nativeController, owner, githubApp, {
      apiOrigin,
      ca: tls.ca,
      clock,
    });
    nativeController.registerDriver(runtime.computeDriver);
    nativeController.selectDriver("compute", runtime.computeDriver.id);
    installSelectedSandboxDrivers(nativeController, runtime);
    const app = createApp(nativeController);
    const request = (
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      url: string,
      body?: unknown,
    ) => inject(method, url, body, app);
    const catalog = await request("GET", `${base}/agents/repository-options`);
    assert.equal(catalog.statusCode, 200, catalog.body);
    assert.deepEqual(
      catalog
        .json()
        .data.map(
          ({ repositoryRef, githubAccess }: { repositoryRef: string; githubAccess: unknown }) => ({
            repositoryRef,
            githubAccess,
          }),
        ),
      registryRepositories.map(({ repository, repositoryRef }, index) => ({
        repositoryRef,
        githubAccess: {
          repository: index === 1 ? repository.split("/")[1] : repository,
          access: index === 2 ? "read" : "write",
        },
      })),
    );
    const appKey = github.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const client = await request("POST", "/credential-clients", {
      kind: "github-app",
      displayName: "GitHub App for Agent repositories",
      appId: fixtureAppId,
      privateKey: appKey,
    });
    assert.equal(client.statusCode, 201);
    assert.equal(client.body.includes("PRIVATE KEY"), false);
    const clientId = client.json().data.id;
    const registerScopedClient = (displayName: string, scope: string) =>
      request("POST", "/credential-clients", {
        kind: "github-app",
        displayName,
        namespaceId: scope,
        appId: fixtureAppId,
        privateKey: appKey,
      });
    const namespaceClient = await registerScopedClient("Namespace GitHub App", namespaceId);
    assert.equal(namespaceClient.statusCode, 201, namespaceClient.body);
    const namespaceClientId: string = namespaceClient.json().data.id;
    const foreignClient = await registerScopedClient(
      "Other Namespace GitHub App",
      otherNamespaceId,
    );
    assert.equal(foreignClient.statusCode, 201, foreignClient.body);
    const foreignClientId: string = foreignClient.json().data.id;
    const listedClients = await request("GET", "/credential-clients");
    assert.equal(listedClients.statusCode, 200, listedClients.body);
    assert.deepEqual(
      listedClients
        .json()
        .data.map((entry: { id: string; kind: string; namespaceId?: string; appId: string }) => ({
          id: entry.id,
          kind: entry.kind,
          namespaceId: entry.namespaceId,
          appId: entry.appId,
        }))
        .sort((left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id)),
      [
        { id: clientId, kind: "github-app", namespaceId: undefined, appId: fixtureAppId },
        { id: namespaceClientId, kind: "github-app", namespaceId, appId: fixtureAppId },
        {
          id: foreignClientId,
          kind: "github-app",
          namespaceId: otherNamespaceId,
          appId: fixtureAppId,
        },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
    assert.equal(listedClients.body.includes("PRIVATE KEY"), false);
    const sourceInput = {
      name: "Shared GitHub",
      type: "github-app-installation",
      clientId,
      repositoryRefs: repositories.map(({ repositoryRef }) => repositoryRef),
    };
    // The Repository selection is valid here. A Client owned by another Namespace must
    // fail before either its private signer or GitHub's authenticated issuer is reached.
    const readsBeforeCrossNamespace = core.reads;
    const issuerCallsBeforeCrossNamespace = github.trace.length;
    const crossNamespaceSource = await request(
      "POST",
      `/namespaces/${otherNamespaceId}/credential-sources`,
      {
        ...sourceInput,
        clientId: namespaceClientId,
      },
    );
    assert.equal(crossNamespaceSource.statusCode, 409, crossNamespaceSource.body);
    assert.equal(crossNamespaceSource.json().error.code, "RESOURCE_CONFLICT");
    assert.equal(core.reads, readsBeforeCrossNamespace);
    assert.equal(github.trace.length, issuerCallsBeforeCrossNamespace);
    assert.deepEqual(
      await state.read((view) => view.credentialSources.listCredentialSources(otherNamespaceId)),
      [],
    );
    const unavailable = await request("POST", `${base}/credential-sources`, {
      ...sourceInput,
      repositoryRefs: ["not-approved"],
    });
    assert.equal(unavailable.statusCode, 400, unavailable.body);
    assert.equal(github.issuesOfTokens.length, 0);
    github.setAppIdentityId(Number(fixtureAppId) + 1);
    const wrongInstallation = await request("POST", `${base}/credential-sources`, sourceInput);
    assert.equal(wrongInstallation.statusCode, 503, wrongInstallation.body);
    assert.equal(github.issuesOfTokens.length, 0);
    github.setAppIdentityId(Number(fixtureAppId));
    // The reply lists the right short names but a different owner. No Source can gain custody.
    const wrongOwner = await request("POST", `${base}/credential-sources`, sourceInput);
    assert.equal(wrongOwner.statusCode, 503, wrongOwner.body);
    assert.equal(
      github.trace.filter(
        ({ method, target }) => method === "DELETE" && target === "/installation/token",
      ).length,
      1,
    );
    const sourcesAfterRejection = await request("GET", `${base}/credential-sources`);
    assert.equal(sourcesAfterRejection.statusCode, 200, sourcesAfterRejection.body);
    assert.deepEqual(sourcesAfterRejection.json().data, []);
    corruptedReply = undefined;
    const modelSource = await createModel(owner);
    const config = await request("POST", `${base}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-4.1"),
    });
    assert.equal(config.statusCode, 201, config.body);
    const readsBeforeCrossNamespaceAgent = core.reads;
    const issuerCallsBeforeCrossNamespaceAgent = github.trace.length;
    const crossNamespaceAgent = await request("POST", `${base}/agents`, {
      name: `Cross Namespace Client ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
      repositoryAccess: {
        githubAppClientId: foreignClientId,
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: repositories[0]!.repositoryRef, access: "read" }],
      },
    });
    assert.equal(crossNamespaceAgent.statusCode, 409, crossNamespaceAgent.body);
    assert.equal(crossNamespaceAgent.json().error.code, "RESOURCE_CONFLICT");
    assert.equal(
      crossNamespaceAgent.json().error.message,
      "Select a GitHub App Client available in this Namespace for the approved installation and selected TokenService.",
    );
    assert.equal(core.reads, readsBeforeCrossNamespaceAgent);
    assert.equal(github.trace.length, issuerCallsBeforeCrossNamespaceAgent);
    Reflect.set(core, "secretUid", randomUUID());
    const directKey = await request("POST", `${base}/secrets`, {
      name: "Direct key cannot replace selected Source custody",
      value: "synthetic-model-key",
    });
    assert.equal(directKey.statusCode, 201, directKey.body);
    const directKeyDraft = await request("POST", `${base}/agents`, {
      name: `Direct key ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "api_key", source: directKey.json().data.ref },
    });
    assert.equal(directKeyDraft.statusCode, 400, directKeyDraft.body);
    assert.match(directKeyDraft.json().error.message, /enroll.*as a TokenService Source/i);
    const issueCountBeforeSave = github.issuesOfTokens.length;
    const selected = (access: "read" | "write", first: "read" | "write" = "read") => ({
      githubAppClientId: clientId,
      defaultProfile: "github-repository" as const,
      repositories: [
        { repositoryRef: repositories[0]!.repositoryRef, access: first },
        { repositoryRef: repositories[1]!.repositoryRef, access },
      ],
    });
    const withoutClient = {
      defaultProfile: "github-repository",
      repositories: [{ repositoryRef: repositories[0]!.repositoryRef }],
    };
    const missingClient = await request("POST", `${base}/agents`, {
      name: `Missing Git Client ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
      repositoryAccess: withoutClient,
    });
    assert.equal(missingClient.statusCode, 400, missingClient.body);
    assert.match(missingClient.json().error.message, /select a GitHub App Client/i);
    assert.equal(github.issuesOfTokens.length, issueCountBeforeSave);

    // The Namespace registry can issue writes, but the Installation ceiling permits only reads
    // on the third repository. Refuse the Agent request before any provider mint.
    const broaderAgent = await request("POST", `${base}/agents`, {
      name: `Broader Git ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
      repositoryAccess: {
        githubAppClientId: clientId,
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: ungranted.repositoryRef, access: "write" }],
      },
    });
    assert.equal(broaderAgent.statusCode, 409, broaderAgent.body);
    assert.equal(broaderAgent.json().error.code, "RESOURCE_CONFLICT");
    assert.equal(github.issuesOfTokens.length, issueCountBeforeSave);

    // This delegate may deploy the saved Agent and use its model Source, but cannot enroll a
    // Namespace credential Source. A deployment must not turn Agent deployment into mint authority.
    const { id: delegateId, headers: delegateHeaders } = await namespaceMember(
      { app, pool, inject, namespaceId },
      "Repository deploy delegate",
      deploymentPermissions,
    );
    const deniedClientList = await app.inject({
      method: "GET",
      url: "/credential-clients",
      headers: delegateHeaders,
    });
    assert.equal(deniedClientList.statusCode, 403, deniedClientList.body);
    const createsBeforeDeniedRegistration = core.calls.createNamespacedSecret;
    const issuerCallsBeforeDeniedRegistration = github.trace.length;
    const deniedClientRegistration = await app.inject({
      method: "POST",
      url: "/credential-clients",
      headers: delegateHeaders,
      payload: {
        kind: "github-app",
        displayName: "Not an Installation administrator",
        namespaceId,
        appId: fixtureAppId,
        privateKey: appKey,
      },
    });
    assert.equal(deniedClientRegistration.statusCode, 403, deniedClientRegistration.body);
    assert.equal(core.calls.createNamespacedSecret, createsBeforeDeniedRegistration);
    assert.equal(github.trace.length, issuerCallsBeforeDeniedRegistration);
    const insertAlteredRevision = (revision: AgentRevision, field: string[], value: unknown) =>
      pool.query(
        `INSERT INTO occ.agent_revisions
           (id, namespace_id, agent_id, revision_number, admitted_spec, admitted_at,
            backend_id, gateway_managed_mode)
         SELECT $4, namespace_id, agent_id, revision_number + 1,
                jsonb_set(admitted_spec, $5::text[], $6::jsonb),
                admitted_at, backend_id, gateway_managed_mode
           FROM occ.agent_revisions
          WHERE namespace_id=$1 AND agent_id=$2 AND id=$3`,
        [
          namespaceId,
          revision.agentId,
          revision.id,
          `rev_${randomUUID()}`,
          field,
          JSON.stringify(value),
        ],
      );
    const publicationRequest = (repository: string) => ({
      binary: "/usr/local/bin/gh",
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: {
        type: "http" as const,
        method: "POST",
        path: `/repos/${repository}/pulls`,
      },
    });
    const agents: string[] = [];
    let gitSourceId: string | undefined;
    for (const access of ["write", "read"] as const) {
      const grants = [
        {
          repository: repositories[0]!.repository,
          access: access === "read" ? ("write" as const) : ("read" as const),
        },
        { repository: repositories[1]!.repository, access },
      ];
      const created = await request("POST", `${base}/agents`, {
        name: `Saved Git ${randomUUID()}`,
        configurationId: config.json().data.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: modelSource.id },
        credentialSources: [{ sourceId: modelSource.id }],
        repositoryAccess: selected("read"),
      });
      assert.equal(created.statusCode, 201, created.body);
      const agent = created.json().data;
      assert.equal(agent.gatewayManagedMode, true);
      assert.deepEqual(agent.credentialSources, [{ sourceId: modelSource.id }]);
      if (gitSourceId !== undefined) {
        const explicitSource = await request("PATCH", `${base}/agents/${agent.id}`, {
          configurationId: config.json().data.id,
          credentialSources: [{ sourceId: modelSource.id }, { sourceId: gitSourceId }],
        });
        assert.equal(explicitSource.statusCode, 409, explicitSource.body);
        assert.match(
          explicitSource.json().error.message,
          /deployment selects the repository credential source/i,
        );
      } else {
        const missingClient = await request("PATCH", `${base}/agents/${agent.id}`, {
          configurationId: config.json().data.id,
          repositoryAccess: withoutClient,
        });
        assert.equal(missingClient.statusCode, 400, missingClient.body);
      }
      const updated = await request("PATCH", `${base}/agents/${agent.id}`, {
        configurationId: config.json().data.id,
        repositoryAccess: selected(access, grants[0]!.access),
      });
      assert.equal(updated.statusCode, 200, updated.body);
      assert.deepEqual(updated.json().data.credentialSources, [{ sourceId: modelSource.id }]);
      assert.equal(github.issuesOfTokens.length, issueCountBeforeSave + agents.length);
      const path = `${base}/agents/${agent.id}/sandbox-policy/networking`;
      const current = await request("GET", path);
      assert.equal(current.statusCode, 200, current.body);
      assert.equal(current.json().data.policy.repositoryNetworkPolicy, undefined);
      if (agents.length === 0) {
        // The ordinary Console draft has no manually authored model network rule.
        assert.deepEqual(current.json().data.policy.additions, []);
      } else {
        // Preserve coverage for an independently saved model rule on the peer Agent.
        assert.equal(
          (await request("PATCH", `${path}/editing`, { enabled: true })).statusCode,
          200,
        );
        const saved = await request("PUT", path, {
          expectedVersion: current.json().data.policy.version,
          additions: [modelGrant],
        });
        assert.equal(saved.statusCode, 200, saved.body);
      }
      assert.equal(github.issuesOfTokens.length, issueCountBeforeSave + agents.length);
      if (agents.length === 0) {
        // The saved Agent already pins this Client before its first Git Source exists.
        const clientDelete = await request("DELETE", `/credential-clients/${clientId}`);
        assert.equal(clientDelete.statusCode, 409, clientDelete.body);
        assert.match(
          clientDelete.json().error.message,
          /Agent draft.*references this GitHub App Client/i,
        );
        assert.equal(github.issuesOfTokens.length, issueCountBeforeSave);
        const beforeDeployment = await request("GET", `${base}/credential-sources`);
        assert.equal(beforeDeployment.statusCode, 200, beforeDeployment.body);
        assert.ok(
          beforeDeployment
            .json()
            .data.every(({ type }: { type: string }) => type !== "github-app-installation"),
        );
        const denied = await app.inject({
          method: "POST",
          url: `${base}/agents/${agent.id}/deploy`,
          headers: delegateHeaders,
          payload: {},
        });
        assert.equal(denied.statusCode, 403, denied.body);
        assert.match(denied.json().error.message, /CredentialSource create/);
        assert.equal(github.issuesOfTokens.length, issueCountBeforeSave);
        const denial = await pool.query(
          `SELECT kind,outcome FROM occ.audit_events
             WHERE actor_id=$1 AND resource_id=$2 AND action='openclaw.agents.deploy'`,
          [delegateId, agent.id],
        );
        assert.deepEqual(denial.rows, [{ kind: "authorization_denial", outcome: "denied" }]);

        // A Client saved before Clients recorded an installation token URL has an empty list
        // and stays untrusted. Saving or deploying with it names re-registration instead.
        const legacyClientId = `ccr_${randomUUID()}`;
        await pool.query(
          `INSERT INTO occ.oauth_clients (id, kind, namespace_id, token_service_instance_id,
             created_at, display_name, app_id, registration_state, registration_ref, backend_ref,
             allowed_token_urls)
           SELECT $1, kind, namespace_id, token_service_instance_id, created_at,
             'GitHub App registered before token URLs', app_id, registration_state,
             registration_ref, backend_ref, '{}'
           FROM occ.oauth_clients WHERE id=$2`,
          [legacyClientId, clientId],
        );
        const legacyRotation = await request(
          "POST",
          `/credential-clients/${legacyClientId}/rotate`,
          {
            kind: "github-app",
            privateKey: appKey,
          },
        );
        assert.equal(legacyRotation.statusCode, 409, legacyRotation.body);
        assert.match(legacyRotation.json().error.message, /Register a new GitHub App Client/);
        const reregister = /Register the GitHub App Client again and select the new Client/;
        const legacyDraft = await request("POST", `${base}/agents`, {
          name: `Legacy Git Client ${randomUUID()}`,
          configurationId: config.json().data.id,
          executionMode: "dedicated",
          harnessAuth: { method: "credential_source", sourceId: modelSource.id },
          credentialSources: [{ sourceId: modelSource.id }],
          repositoryAccess: { ...selected("read"), githubAppClientId: legacyClientId },
        });
        assert.equal(legacyDraft.statusCode, 409, legacyDraft.body);
        assert.equal(legacyDraft.json().error.code, "RESOURCE_CONFLICT");
        assert.match(legacyDraft.json().error.message, reregister);
        const pointAgentAt = (id: string) =>
          pool.query(
            `UPDATE occ.agents SET repository_access=jsonb_set(repository_access,
               '{githubAppClientId}', to_jsonb($2::text)) WHERE id=$1`,
            [agent.id, id],
          );
        await pointAgentAt(legacyClientId);
        const legacyDeploy = await request("POST", `${base}/agents/${agent.id}/deploy`, {}).finally(
          () => pointAgentAt(clientId),
        );
        assert.equal(legacyDeploy.statusCode, 409, legacyDeploy.body);
        assert.equal(legacyDeploy.json().error.code, "RESOURCE_CONFLICT");
        assert.match(legacyDeploy.json().error.message, reregister);
        assert.equal(github.issuesOfTokens.length, issueCountBeforeSave);
        await pool.query("DELETE FROM occ.oauth_clients WHERE id=$1", [legacyClientId]);

        // The selected Client authenticates, but the installation belongs to another App.
        // Deployment must explain the setup failure without minting or enrolling a Git Source.
        github.setAppIdentityId(Number(fixtureAppId) + 1);
        const enrollmentFailure = await request("POST", `${base}/agents/${agent.id}/deploy`, {});
        assert.equal(enrollmentFailure.statusCode, 503, enrollmentFailure.body);
        assert.match(
          enrollmentFailure.json().error.message,
          /Verify that the registered GitHub App is installed for the selected repositories/,
        );
        assert.equal(github.issuesOfTokens.length, issueCountBeforeSave);
        const sources = await request("GET", `${base}/credential-sources`);
        assert.equal(sources.statusCode, 200, sources.body);
        assert.ok(
          sources
            .json()
            .data.every(({ type }: { type: string }) => type !== "github-app-installation"),
        );
        github.setAppIdentityId(Number(fixtureAppId));
      }
      const admitted = await request("POST", `${base}/agents/${agent.id}/deploy`, {});
      assert.equal(github.issuesOfTokens.length, issueCountBeforeSave + 1);
      assert.equal(admitted.statusCode, 202, admitted.body);
      const revision = await nativeController.transact((unit) =>
        unit.revisions.findRevision(namespaceId, agent.id, admitted.json().data.id),
      );
      assert.ok(revision);
      const repositorySnapshot = revision.credentialSources?.find(
        ({ sourceType }) => sourceType === "github-app-installation",
      );
      assert.ok(repositorySnapshot);
      gitSourceId ??= repositorySnapshot.sourceId;
      assert.equal(repositorySnapshot.sourceId, gitSourceId);
      // Worker must accept the PostgreSQL-loaded policy after JSONB changes object key order.
      assert.equal(isNativeStagedRepositoryRevision(revision), true);
      const authority = revision.repositoryCredentials;
      assert.ok(authority);
      assert.equal(authority.authorization, "credential_source");
      assert.deepEqual(Object.keys(authority).sort(), ["authorization", "bindings", "driver"]);
      assert.deepEqual(admitted.json().data.repositoryCredentials, {
        driver: authority.driver,
        grants,
        bindings: repositories.map(({ repositoryRef }) => ({
          repositoryRef,
          profile: "github-repository",
        })),
      });
      const deployedPolicy = revision.credentialDeployment;
      assert.ok(deployedPolicy);
      const publication = grants
        .filter((g) => g.access === "write")
        .map((g) => publicationRequest(g.repository));
      const repositoryInjection = deployedPolicy.injectionPolicies.find(
        ({ bindingRef }) => bindingRef === "repository",
      );
      assert.ok(repositoryInjection);
      assert.deepEqual(
        deployedPolicy.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
        [...grants.map(({ repository }) => metadataRequest(repository)), ...publication],
      );
      assert.deepEqual(
        repositoryInjection.allowedRequests.filter(({ host }) => host === "api.github.com"),
        publication.map((request) => ({ ...request, presentation: { header: "authorization" } })),
      );
      if (agents.length === 0) {
        // The obsolete standalone snapshot has a valid finite deadline and the same grants;
        // removing the Source marker cannot turn it into an eligible native revision.
        const obsoleteAuthority = {
          driver: authority.driver,
          bindings: authority.bindings,
          deadlineWallMs: Date.now() + 600_000,
        };
        assert.equal(
          isNativeStagedRepositoryRevision({
            ...revision,
            repositoryCredentials: obsoleteAuthority,
          }),
          false,
        );
        // A writer cannot grant publication on a Read target by adding the identical
        // request to both policy lists. The immutable revision still enforces its Write grant.
        const readTarget = publicationRequest(repositories[0]!.repository);
        await assert.rejects(
          () =>
            insertAlteredRevision(revision, ["credential_deployment"], {
              ...deployedPolicy,
              networkAccessPolicy: {
                allowed: [...deployedPolicy.networkAccessPolicy.allowed, readTarget],
              },
              injectionPolicies: deployedPolicy.injectionPolicies.map((injection) =>
                injection.bindingRef === "repository"
                  ? {
                      ...injection,
                      allowedRequests: [
                        ...injection.allowedRequests,
                        { ...readTarget, presentation: { header: "authorization" } },
                      ],
                    }
                  : injection,
              ),
            }),
          { code: "23514", constraint: "agent_revisions_execution_admission" },
        );
        // Use the application role's real write path to check the authority/context invariant.
        await assert.rejects(
          () => insertAlteredRevision(revision, ["repository_credentials"], obsoleteAuthority),
          {
            code: "23514",
            constraint: "agent_revisions_source_backed_repository_authorization",
          },
        );
        // A stored revision cannot manufacture write authority from the Agent's saved read
        // request, even when its finite Source can issue write-capable installation tokens.
        await assert.rejects(
          () =>
            insertAlteredRevision(
              revision,
              ["sandbox_policy", "repositoryNetworkPolicy", "grants", "0", "access"],
              "write",
            ),
          { code: "23514", where: /guard_sandbox_repository_policy_revision/ },
        );
      }
      assert.deepEqual(admitted.json().data.credentialSources, [
        { sourceId: modelSource.id },
        { sourceId: gitSourceId },
      ]);
      assert.deepEqual(
        revision.credentialSources?.map(({ sourceId }) => sourceId),
        [modelSource.id, gitSourceId],
      );
      assert.deepEqual(revision.sandboxPolicy?.repositoryNetworkPolicy?.grants, grants);
      if (agents.length === 0) {
        // Admission derives only the reviewed preset requests for every process in the Sandbox.
        assert.deepEqual(
          deployedPolicy.networkAccessPolicy.allowed.filter(({ host }) => host === "chatgpt.com"),
          [
            { method: "POST", path: "/backend-api/codex/responses" },
            { method: "GET", path: "/backend-api/wham/accounts/check" },
            { method: "GET", path: "/backend-api/wham/config/bundle" },
          ].map(({ method, path }) => ({
            binary: ANY_EXECUTABLE,
            host: "chatgpt.com",
            ports: [{ from: 443, to: 443 }],
            requestPolicy: { type: "http", method, path },
          })),
        );
      }
      // The designated curl GET routes must remain network-only even when gh POST uses the same host.
      assert.ok(
        deployedPolicy.injectionPolicies.every(({ allowedRequests }) =>
          allowedRequests.every(
            ({ binary, host, requestPolicy }) =>
              binary !== metadataGrant.binary ||
              host !== metadataGrant.host ||
              requestPolicy?.type !== "http" ||
              requestPolicy.method !== "GET",
          ),
        ),
      );
      // The public policy must already be present on the held Sandbox if it receives a Source withdrawal.
      assert.ok(revision.sandboxPolicy);
      const { idle, admitted: active } = stagedCredentialPolicies(
        { network_policies: revision.sandboxPolicy.defaults },
        revision,
        revision.sandboxPolicy,
      );
      for (const policy of [idle, active]) {
        const metadataEndpoints = Object.values(asRecord(policy.network_policies) ?? {})
          .flatMap(
            (rule) => (asRecord(rule)?.endpoints as Record<string, unknown>[] | undefined) ?? [],
          )
          .filter((endpoint) => endpoint.host === metadataGrant.host);
        assert.deepEqual(
          metadataEndpoints,
          grants.map(({ repository }) => ({
            host: metadataGrant.host,
            ports: [443],
            path: `/repos/${repository}`,
            protocol: "rest",
            enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
            rules: [{ allow: { method: "GET", path: `/repos/${repository}` } }],
            deny_rules: [{ method: "HEAD", path: `/repos/${repository}` }],
          })),
        );
      }
      const repositoryBinding = deployedPolicy.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      );
      assert.equal(repositoryBinding?.sourceRef.id, gitSourceId);
      assert.equal(repositoryBinding?.bindingRef, repositoryInjection.bindingRef);
      const pushes = new Set(
        repositoryInjection.allowedRequests
          .filter(
            ({ requestPolicy }) =>
              requestPolicy?.type === "http" &&
              requestPolicy.method === "POST" &&
              requestPolicy.path.endsWith("/git-receive-pack"),
          )
          .map(({ requestPolicy }) =>
            requestPolicy?.type === "http" ? requestPolicy.path : undefined,
          ),
      );
      assert.deepEqual(
        [...pushes],
        grants
          .filter(({ access }) => access === "write")
          .map(({ repository }) => `/${repository}.git/git-receive-pack`),
      );
      agents.push(agent.id);
    }
    assert.ok(gitSourceId);
    const enrolled = await request("GET", `${base}/credential-sources/${gitSourceId}`);
    assert.equal(enrolled.statusCode, 200, enrolled.body);
    const gitSource = enrolled.json().data;
    assert.equal(gitSource.type, "github-app-installation");
    assert.equal(gitSource.clientId, clientId);
    const allowedShortNames = repositories.map(({ repository }) => repository.split("/")[1]).sort();
    assert.deepEqual(
      github.issuesOfTokens.map(({ requestedNames }) => requestedNames),
      [allowedShortNames, allowedShortNames],
    );
    assert.deepEqual(
      gitSource.scope.repositories,
      repositories.map(({ repositoryId, repository }) => ({ repositoryId, repository })),
    );
    // Staged TokenService Git never exposes /issues routes, so Source issuance drops unreachable issues permission.
    assert.deepEqual(gitSource.scope.permissions, {
      contents: "write",
      metadata: "read",
      pull_requests: "write",
    });
    // A requested ref outside the configured Repository choices cannot reach Source issuance.
    const mintsBeforeDeniedSelection = github.issuesOfTokens.length;
    const outside = await request("POST", `${base}/agents`, {
      name: `Outside Registry ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      repositoryAccess: {
        defaultProfile: "github-repository",
        githubAppClientId: clientId,
        repositories: [{ repositoryRef: "unapproved-ref", access: "read" }],
      },
    });
    assert.equal(outside.statusCode, 400, outside.body);
    assert.equal(github.issuesOfTokens.length, mintsBeforeDeniedSelection);
    assert.equal(new Set(agents).size, 2);

    const modelOnly = await request("POST", `${base}/agents`, {
      name: `Existing model Agent ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
    });
    assert.equal(modelOnly.statusCode, 201, modelOnly.body);
    const agentId = modelOnly.json().data.id;
    const agentPath = `${base}/agents/${agentId}`;
    const existingPolicyPath = `${agentPath}/sandbox-policy/networking`;
    const editing = await request("PATCH", `${existingPolicyPath}/editing`, { enabled: true });
    assert.equal(editing.statusCode, 200, editing.body);
    const initialPolicy = await request("GET", existingPolicyPath);
    assert.equal(initialPolicy.statusCode, 200, initialPolicy.body);
    assert.deepEqual(initialPolicy.json().data.repositoryNetworkPolicyCeiling, []);
    const savedModelPolicy = await request("PUT", existingPolicyPath, {
      expectedVersion: initialPolicy.json().data.policy.version,
      additions: [modelGrant],
    });
    assert.equal(savedModelPolicy.statusCode, 200, savedModelPolicy.body);
    const first = await request("POST", `${agentPath}/deploy`, {});
    assert.equal(first.statusCode, 202, first.body);
    const firstId = first.json().data.id;
    const firstRevision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, agentId, firstId),
    );
    assert.equal(firstRevision?.executionAdmission.mode, "standalone");
    assert.equal(firstRevision?.sandboxPolicy?.repositoryNetworkPolicy, undefined);
    assert.equal(firstRevision?.repositoryCredentials, undefined);
    // This workflow exercises API admission and PostgreSQL. Settle the runtime
    // pointer through the same persistence operations the Worker uses.
    assert.equal(
      (
        await state.transact((unit) =>
          unit.agents.compareAndSetActiveRevision(namespaceId, agentId, undefined, firstId),
        )
      )?.activeRevisionId,
      firstId,
    );
    // This revision uses only its model Source. Withdrawal must hide whether an unused Source exists.
    for (const sourceId of [gitSource.id, `cs_${randomUUID()}`]) {
      const withdrawal = await request(
        "POST",
        `${agentPath}/credential-sources/${sourceId}/withdraw`,
      );
      assert.equal(withdrawal.statusCode, 409, withdrawal.body);
      assert.deepEqual(withdrawal.json().error, {
        code: "RESOURCE_CONFLICT",
        message: WITHDRAWAL_SOURCE_NOT_USED,
      });
    }
    const draft = await request("PATCH", agentPath, {
      configurationId: config.json().data.id,
      repositoryAccess: {
        githubAppClientId: clientId,
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: repositories[0]!.repositoryRef, access: "read" }],
      },
    });
    assert.equal(draft.statusCode, 200, draft.body);
    assert.deepEqual(draft.json().data.credentialSources, [{ sourceId: modelSource.id }]);
    const view = await request("GET", existingPolicyPath);
    assert.equal(view.statusCode, 200, view.body);
    assert.deepEqual(view.json().data.policy.additions, [modelGrant]);
    assert.equal(view.json().data.policy.repositoryNetworkPolicy, undefined);
    const newGrants = repositories.map(({ repository }, index) => ({
      repository,
      access: index === 0 ? "write" : "read",
    }));
    const active = await request("GET", agentPath);
    assert.equal(active.statusCode, 200, active.body);
    assert.equal(active.json().data.activeRevisionId, firstId);
    const live = await request("POST", `${agentPath}/deploy`, {});
    assert.equal(live.statusCode, 409, live.body);
    assert.match(live.body, /Complete Stop before deploying again/);
    assert.equal(
      github.issuesOfTokens.length,
      issueCountBeforeSave + 1,
      "an active Agent cannot cause a mint for its newly selected Repository scope",
    );
    const stopped = await request("POST", `${agentPath}/stop`);
    assert.equal(stopped.statusCode, 202, stopped.body);
    const retired = await state.transact((unit) =>
      unit.agents.compareAndClearActiveRevision(namespaceId, agentId, firstId),
    );
    assert.equal(retired?.desiredRuntimeState, "stopped");
    assert.equal(retired?.activeRevisionId, undefined);
    const sharedScope = await request("PATCH", agentPath, {
      configurationId: config.json().data.id,
      repositoryAccess: selected("read", "write"),
    });
    assert.equal(sharedScope.statusCode, 200, sharedScope.body);
    // The former deadline was calculated from the controller clock. Make that input old enough
    // that the deadline would already have elapsed, while keeping the database clock and token current.
    const formerDeadline = Date.now() - 1_000;
    admissionTime = new Date(formerDeadline - 600_000);
    const second = await request("POST", `${agentPath}/deploy`, {}).finally(() => {
      admissionTime = undefined;
    });
    assert.equal(second.statusCode, 202, second.body);
    const history = await state.read((view) => view.revisions.listRevisions(namespaceId, agentId));
    assert.deepEqual(history[0], firstRevision);
    const agedRevision = history[1];
    assert.ok(agedRevision && isNativeStagedRepositoryRevision(agedRevision));
    assert.equal(agedRevision.id, second.json().data.id);
    assert.equal(agedRevision.revision, 2);
    assert.ok(Date.parse(agedRevision.createdAt) > formerDeadline);
    assert.deepEqual(agedRevision.sandboxPolicy?.additions, [modelGrant]);
    assert.deepEqual(agedRevision.sandboxPolicy?.repositoryNetworkPolicy?.grants, newGrants);

    assert.equal(
      github.issuesOfTokens.length,
      2,
      "admitting peer Agents must reuse the Source token instead of minting Agent variants",
    );

    // Renewing an enrolled Source uses the verified IDs. A mismatched reply cannot
    // replace the active credential or turn the Source back into a name selector.
    const installedSource = {
      sourceRef: { kind: "credential_source" as const, namespaceId, id: gitSource.id },
      tokenServiceInstanceId: nativeController.currentTokenServiceInstanceId(),
    };
    const beforeRenewal = await owner.resolveCredential(installedSource, t.signal);
    corruptedReply = "id";
    await assert.rejects(
      () => owner.forceRefresh(installedSource, t.signal),
      /usable installation token/,
    );
    assert.equal(
      (await owner.resolveCredential(installedSource, t.signal)).version,
      beforeRenewal.version,
    );
    assert.equal(
      github.trace.filter(
        ({ method, target }) => method === "DELETE" && target === "/installation/token",
      ).length,
      2,
    );
    corruptedReply = undefined;
    assert.deepEqual(
      github.issuesOfTokens.slice(2).map(({ repositoryIds, requestedNames }) => ({
        repositoryIds,
        requestedNames,
      })),
      Array.from({ length: 1 }, () => ({
        repositoryIds: repositories.map(({ repositoryId }) => Number(repositoryId)),
        requestedNames: undefined,
      })),
    );

    // A short registry name can be selected under its matching full-name Installation ceiling.
    // Neither saving nor changing this intent creates a Source or calls the provider.
    const beforeMixedSave = github.issuesOfTokens.length;
    const mixed = await request("POST", `${base}/agents`, {
      name: `Mixed selector ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
      repositoryAccess: {
        githubAppClientId: clientId,
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: repositories[0]!.repositoryRef, access: "read" }],
      },
    });
    assert.equal(mixed.statusCode, 201, mixed.body);
    const mixedId = mixed.json().data.id;
    const options = await request("GET", `${base}/agents/${mixedId}/repository-options`);
    assert.equal(options.statusCode, 200, options.body);
    assert.deepEqual(
      options
        .json()
        .data.find(
          ({ repositoryRef }: { repositoryRef: string }) =>
            repositoryRef === repositories[0]!.repositoryRef,
        )?.githubAccess,
      { repository: repositories[0]!.repository, access: "write" },
    );
    const mixedUpdated = await request("PATCH", `${base}/agents/${mixedId}`, {
      configurationId: config.json().data.id,
      repositoryAccess: {
        githubAppClientId: clientId,
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: repositories[0]!.repositoryRef, access: "write" }],
      },
    });
    assert.equal(mixedUpdated.statusCode, 200, mixedUpdated.body);
    assert.equal(github.issuesOfTokens.length, beforeMixedSave);

    // Another caller may create Sources but cannot operate the first caller's exact Git Source.
    // It must receive its own finite Source instead of reusing or gaining access to that Source.
    const { id: creatorId, headers: creatorHeaders } = await namespaceMember(
      { app, pool, inject, namespaceId },
      "Repository Source creator",
      [
        { action: "create", resourceKind: "credential_source" },
        { action: "deploy", resourceKind: "agent" },
        { action: "read", resourceKind: "agent" },
        { action: "operate", resourceKind: "agent" },
        { action: "update", resourceKind: "agent" },
        { action: "manage_policy", resourceKind: "agent" },
        { action: "read", resourceKind: "namespace" },
        { action: "read", resourceKind: "sandbox_policy" },
        { action: "update", resourceKind: "sandbox_policy" },
      ],
    );
    const modelOperatorRole = await request("POST", `${base}/iam/roles`, {
      name: "Exact model Source operator",
      permissions: [{ action: "operate", resourceKind: "credential_source" }],
    });
    assert.equal(modelOperatorRole.statusCode, 201, modelOperatorRole.body);
    const modelOperator = await request("POST", `${base}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: creatorId,
      roleId: modelOperatorRole.json().data.id,
      resourceKind: "credential_source",
      resourceId: modelSource.id,
    });
    assert.equal(modelOperator.statusCode, 201, modelOperator.body);
    const creatorRequest = (method: "GET" | "POST", url: string, payload?: object) =>
      app.inject({
        method,
        url,
        headers: creatorHeaders,
        ...(payload === undefined ? {} : { payload }),
      });
    const creatorOptions = await creatorRequest(
      "GET",
      `${base}/agents/${mixedId}/repository-options`,
    );
    assert.equal(creatorOptions.statusCode, 200, creatorOptions.body);
    assert.ok(creatorOptions.json().data.every((option: object) => !("githubAccess" in option)));
    const canOperate = async (sourceId: string) =>
      (
        await nativeController.selectedDriver("iam").authorize({
          principalId: creatorId,
          action: "operate",
          resource: { kind: "credential_source", namespaceId, id: sourceId },
        })
      ).allowed;
    assert.equal(await canOperate(modelSource.id), true);
    assert.equal(await canOperate(gitSource.id), false);
    const renewalPath = `${base}/credential-sources/${gitSource.id}/rotate`;
    const mintsBeforeForbiddenRenewal = github.issuesOfTokens.length;
    const forbiddenRenewal = await creatorRequest("POST", renewalPath);
    assert.equal(forbiddenRenewal.statusCode, 403, forbiddenRenewal.body);
    assert.equal(github.issuesOfTokens.length, mintsBeforeForbiddenRenewal);
    const creatorAgent = await request("PATCH", `${base}/agents/${mixedId}`, {
      configurationId: config.json().data.id,
      repositoryAccess: selected("read", "write"),
    });
    assert.equal(creatorAgent.statusCode, 200, creatorAgent.body);
    const creatorAgentId = creatorAgent.json().data.id;
    const creatorPolicyPath = `${base}/agents/${creatorAgentId}/sandbox-policy/networking`;
    assert.equal(
      (await request("PATCH", `${creatorPolicyPath}/editing`, { enabled: true })).statusCode,
      200,
    );
    const creatorPolicy = await request("GET", creatorPolicyPath);
    assert.equal(creatorPolicy.statusCode, 200, creatorPolicy.body);
    assert.equal(
      (
        await request("PUT", creatorPolicyPath, {
          expectedVersion: creatorPolicy.json().data.policy.version,
          additions: [modelGrant],
        })
      ).statusCode,
      200,
    );
    const beforeCreatorDeploy = github.issuesOfTokens.length;
    const unreadConfiguration = await creatorRequest(
      "POST",
      `${base}/agents/${creatorAgentId}/deploy`,
      {},
    );
    assert.equal(unreadConfiguration.statusCode, 403, unreadConfiguration.body);
    assert.match(unreadConfiguration.json().error.message, /Configuration read/i);
    assert.equal(github.issuesOfTokens.length, beforeCreatorDeploy);
    const configurationReader = await request("POST", `${base}/iam/roles`, {
      name: "Exact Configuration reader",
      permissions: [{ action: "read", resourceKind: "configuration" }],
    });
    assert.equal(configurationReader.statusCode, 201, configurationReader.body);
    const configurationGrant = await request("POST", `${base}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: creatorId,
      roleId: configurationReader.json().data.id,
      resourceKind: "configuration",
      resourceId: config.json().data.id,
    });
    assert.equal(configurationGrant.statusCode, 201, configurationGrant.body);
    const creatorDeploy = await creatorRequest(
      "POST",
      `${base}/agents/${creatorAgentId}/deploy`,
      {},
    );
    assert.equal(creatorDeploy.statusCode, 202, creatorDeploy.body);
    assert.equal(github.issuesOfTokens.length, beforeCreatorDeploy + 1);
    const creatorRevision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, creatorAgentId, creatorDeploy.json().data.id),
    );
    assert.ok(creatorRevision && isNativeStagedRepositoryRevision(creatorRevision));
    const creatorGitSourceId = creatorRevision.credentialSources?.find(
      ({ sourceType }) => sourceType === "github-app-installation",
    )?.sourceId;
    assert.ok(creatorGitSourceId);
    assert.notEqual(creatorGitSourceId, gitSource.id);
    assert.equal(await canOperate(gitSource.id), false);
    assert.equal(await canOperate(creatorGitSourceId), true);
    const creatorSource = await state.read((view) =>
      view.credentialSources.findCredentialSource(namespaceId, creatorGitSourceId),
    );
    assert.ok(
      creatorSource?.ownerCapability === "token_service" &&
        creatorSource.type === "github-app-installation",
    );
    assert.deepEqual(creatorSource.scope, gitSource.scope);
    const creatorTokenSource = {
      sourceRef: { kind: "credential_source" as const, namespaceId, id: creatorGitSourceId },
      tokenServiceInstanceId: nativeController.currentTokenServiceInstanceId(),
    };
    const creatorCredential = await owner.resolveCredential(creatorTokenSource, t.signal);
    assert.ok(creatorCredential.version);
    assert.ok(creatorCredential.credential);
    assert.ok(creatorCredential.expiresAt);

    // Deny a separate Agent so the peer stays eligible for the later Provider check.
    // Reuse the writer scope here so the later read-only pair must mint its own token.
    const deniedAgent = await request("POST", `${base}/agents`, {
      name: `Git authorization race ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
      repositoryAccess: selected("read", "write"),
    });
    assert.equal(deniedAgent.statusCode, 201, deniedAgent.body);
    const deniedAgentId = deniedAgent.json().data.id;
    const deniedDeployment = await request("POST", `${base}/agents/${deniedAgentId}/deploy`, {});
    assert.equal(deniedDeployment.statusCode, 202, deniedDeployment.body);
    const { deniedRevision, deniedPolicy } = await state.read(async (view) => ({
      deniedRevision: await view.revisions.findRevision(
        namespaceId,
        deniedAgentId,
        deniedDeployment.json().data.id,
      ),
      deniedPolicy: await view.sandboxPolicies.find(namespaceId, deniedAgentId),
    }));
    assert.ok(deniedRevision && isNativeStagedRepositoryRevision(deniedRevision));
    assert.ok(deniedPolicy);
    const deniedWorkKey = `agent_revision:${deniedRevision.id}:reconcile`;

    // Run the actual Worker against the real admission and queue. Control only the Compute
    // workload boundary, since this fixture does not start a Gateway or Sandbox.
    const compute = runtime.computeDriver;
    assert.ok(compute instanceof KubernetesComputeDriver);
    const ready = ({ namespaceId, agentId, id }: Readonly<AgentRevision>) => ({
      namespaceId,
      agentId,
      revisionId: id,
      ready: true,
    });
    let creatorPrepareStarted = false;
    const permitCreatorPrepare = Promise.withResolvers<void>();
    t.mock.method(compute, "preflight", async () => ({ warnings: [] }));
    const prepare = t.mock.method(
      compute,
      "prepareRevision",
      async (revision: AgentRevision, context?: ComputeRevisionContext) => {
        assert.equal(typeof context?.configureCredentialDeployment, "function");
        if (revision.id === creatorRevision.id) {
          creatorPrepareStarted = true;
          await permitCreatorPrepare.promise;
        }
        return ready(revision);
      },
    );
    t.mock.method(compute, "observeRevision", async () => ({ state: "running" as const }));
    const activate = t.mock.method(
      compute,
      "activateRevision",
      async (_revision: AgentRevision) => {},
    );
    const stop = t.mock.method(compute, "stopRevision", async (_revision: AgentRevision) => {});
    t.mock.method(compute, "retireRevision", async () => {});
    const withdraw = t.mock.method(
      compute,
      "withdrawCredentialSource",
      async (_revision: Readonly<AgentRevision>, source: Readonly<CredentialSource>) => ({
        sourceId: source.id,
        state: "revoked" as const,
      }),
    );
    await store.create(
      {
        installationId: controller.installation.id,
        id: `token-service-store-identity:${driver.id}`,
      },
      storeIdentity,
    );
    const workKey = `agent_revision:${agedRevision.id}:reconcile`;
    const maintenancePrefix = `agent_revision:${agedRevision.id}:maintenance:`;
    const cleanupPrefix = `agent_revision:${agedRevision.id}:repository_cleanup:`;
    const firstRepoPeerId = agents[1];
    assert.ok(firstRepoPeerId);
    const [firstRepoPeerRevision] = await state.read((view) =>
      view.revisions.listRevisions(namespaceId, firstRepoPeerId),
    );
    assert.ok(firstRepoPeerRevision && isNativeStagedRepositoryRevision(firstRepoPeerRevision));
    const firstRepoPeerWorkKey = `agent_revision:${firstRepoPeerRevision.id}:reconcile`;
    await pool.query(
      `UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour'
       WHERE namespace_id=$1 AND state='queued'`,
      [namespaceId],
    );
    async function resumeDeployment(key: string) {
      const resumed = await pool.query(
        `UPDATE occ.controller_work SET available_at=clock_timestamp()
         WHERE namespace_id=$1 AND idempotency_key=$2 AND state='queued'`,
        [namespaceId, key],
      );
      assert.equal(resumed.rowCount, 1);
    }
    const work = (key: string) => state.read((view) => view.operations.findWork(key));
    const succeed = (key: string) =>
      waitFor(key, async () => {
        const result = await work(key);
        if (result?.state === "failed_permanent") {
          assert.fail(`${key} failed: ${result.reasonCode}`);
        }
        return result?.state === "succeeded" ? result : undefined;
      });
    const drivers = withInstallationSecret(runtime, driver);
    const workerPool = new pg.Pool({
      connectionString: databaseUrl,
      max: 1,
      options: "-c default_transaction_isolation=repeatable\\ read",
    });
    const worker = createControllerWorker({
      pool: workerPool,
      drivers,
      githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
      pollIntervalMs: 15,
      maxAttempts: 1,
      emit() {},
    });
    const mintsBeforeWorker = github.issuesOfTokens.length;
    try {
      const {
        rows: [workerSession],
      } = await workerPool.query<{ pid: number; isolation: string }>(
        "SELECT pg_backend_pid() AS pid, current_setting('default_transaction_isolation') AS isolation",
      );
      assert.equal(workerSession?.isolation, "repeatable read");

      // PostgreSQL can take a Repeatable Read snapshot before the writer commits. The Worker
      // must reauthorize with the committed policy before handing the revision to Compute.
      const writer = await pool.connect();
      try {
        await writer.query("BEGIN");
        const {
          rows: [writerSession],
        } = await writer.query<{ pid: number }>(
          "SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended($1, 0))",
          ["occ:iam-configuration"],
        );
        assert.ok(writerSession);
        await resumeDeployment(deniedWorkKey);
        await worker.start();
        await waitFor("Worker waits on the IAM policy writer", async () => {
          const result = await pool.query(
            `SELECT 1 FROM pg_locks
             WHERE pid=$1 AND locktype='advisory' AND mode='ShareLock' AND NOT granted
               AND $2 = ANY(pg_blocking_pids(pid))`,
            [workerSession.pid, writerSession.pid],
          );
          return result.rowCount === 1 || undefined;
        });
        assert.equal((await work(deniedWorkKey))?.state, "claimed");
        await writer.query(
          `INSERT INTO occ.iam_restrictions
            (id, namespace_id, action, resource_kind, resource_id, effect)
            VALUES ($1, $2, 'update', 'sandbox_policy', $3, 'deny')`,
          [`restriction-${randomUUID()}`, namespaceId, deniedPolicy.id],
        );
        await writer.query("COMMIT");
      } finally {
        await writer.query("ROLLBACK").finally(() => writer.release());
      }
      const deniedBeforePreparation = await waitFor("the native revision is denied", async () => {
        const result = await work(deniedWorkKey);
        return result?.state === "failed_permanent" ? result : undefined;
      });
      assert.equal(deniedBeforePreparation.reasonCode, "AUTHORIZATION_DENIED");
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(activate.mock.callCount(), 0);
      assert.equal(
        (await state.read((view) => view.agents.findAgent(namespaceId, deniedAgentId)))
          ?.activeRevisionId,
        undefined,
      );

      await resumeDeployment(workKey);
      await succeed(workKey);
      await resumeDeployment(firstRepoPeerWorkKey);
      await succeed(firstRepoPeerWorkKey);
      assert.equal(
        (
          await state.read((view) =>
            view.agents.findAgent(namespaceId, firstRepoPeerRevision.agentId),
          )
        )?.activeRevisionId,
        firstRepoPeerRevision.id,
      );
      assert.ok(
        prepare.mock.calls.some(({ arguments: [revision] }) => revision.id === agedRevision.id),
      );
      const maintenance = await pool.query<{ idempotency_key: string }>(
        `UPDATE occ.controller_work SET available_at=clock_timestamp()
         WHERE namespace_id=$1 AND revision_id=$2 AND starts_with(idempotency_key, $3) AND state='queued'
         RETURNING idempotency_key`,
        [namespaceId, agedRevision.id, maintenancePrefix],
      );
      assert.equal(maintenance.rowCount, 1);
      await succeed(maintenance.rows[0]!.idempotency_key);
      assert.equal(
        (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))?.activeRevisionId,
        agedRevision.id,
      );
      assert.equal(
        stop.mock.calls.some(({ arguments: [revision] }) => revision.id === agedRevision.id),
        false,
      );
      const pendingWork = await pool.query<{ idempotency_key: string }>(
        `SELECT idempotency_key FROM occ.controller_work
         WHERE namespace_id=$1 AND revision_id=$2
           AND ((starts_with(idempotency_key, $3) AND state='queued') OR starts_with(idempotency_key, $4))`,
        [namespaceId, agedRevision.id, maintenancePrefix, cleanupPrefix],
      );
      assert.equal(pendingWork.rowCount, 1);
      assert.ok(pendingWork.rows[0]!.idempotency_key.startsWith(maintenancePrefix));
      assert.equal(withdraw.mock.callCount(), 0);

      // Removing Repository access from the Agent still withdraws the exact Git Source delivery.
      const cleared = await request("PATCH", agentPath, {
        configurationId: config.json().data.id,
        repositoryAccess: { defaultProfile: "github-repository", repositories: [] },
      });
      assert.equal(cleared.statusCode, 200, cleared.body);
      const removal = await succeed(repositoryRemovalWorkKey(agedRevision.id));
      assert.equal(removal.reasonCode, "REPOSITORY_ACCESS_WITHDRAWN");
      assert.deepEqual(
        withdraw.mock.calls.map(({ arguments: [revision, source] }) => [revision.id, source.id]),
        [[agedRevision.id, gitSource.id]],
      );
      const running = await state.read((view) => view.agents.findAgent(namespaceId, agentId));
      assert.equal(running?.activeRevisionId, agedRevision.id);
      assert.equal(running?.desiredRuntimeState, "running");
      const chat = await nativeController.resolveAgentChat(principal.id, agentId, namespaceId);
      assert.equal(chat.revision?.id, agedRevision.id, "Git withdrawal must preserve model chat");
      assert.equal(github.issuesOfTokens.length, mintsBeforeWorker);

      // The creator was authorized when Compute began preparing its native Repository
      // revision. Revocation during preparation must still prevent activation.
      const creatorWork = `agent_revision:${creatorRevision.id}:reconcile`;
      await resumeDeployment(creatorWork);
      await waitFor(
        "creator's admitted native revision enters preparation",
        () => creatorPrepareStarted || undefined,
      );
      const policy = await state.read((view) =>
        view.sandboxPolicies.find(namespaceId, creatorAgentId),
      );
      assert.ok(policy);
      await pool.query(
        `INSERT INTO occ.iam_restrictions
          (id, namespace_id, action, resource_kind, resource_id, effect)
          VALUES ($1, $2, 'update', 'sandbox_policy', $3, 'deny')`,
        [`restriction-${randomUUID()}`, namespaceId, policy.id],
      );
      permitCreatorPrepare.resolve();
      const denied = await waitFor("creator's native revision refuses activation", async () => {
        const result = await work(creatorWork);
        return result?.state === "failed_permanent" ? result : undefined;
      });
      assert.equal(denied.reasonCode, "AUTHORIZATION_DENIED");
      assert.equal(
        activate.mock.calls.some(({ arguments: [revision] }) => revision.id === creatorRevision.id),
        false,
      );
      assert.equal(
        (await state.read((view) => view.agents.findAgent(namespaceId, creatorAgentId)))
          ?.activeRevisionId,
        undefined,
      );
    } finally {
      permitCreatorPrepare.resolve();
      await worker.stop();
    }

    // Make the enrolled receipt due in the controlled Kubernetes store. The actual API
    // lifecycle runs maintenance against PostgreSQL and the signed TLS issuer.
    const gitBinding = agedRevision.credentialDeployment?.bindings.find(
      ({ consumer }) => consumer.kind === "repository",
    );
    assert.ok(gitBinding);
    const provider = await prepareOccTokenServiceProviderCopy({
      client: gatewayClient,
      workspace,
      namespaceId,
      binding: gitBinding,
      requireCurrentVersion: false,
      resolveCredential: () => owner.resolveCredential(installedSource, t.signal),
      signal: t.signal,
    });
    const sourceStorage = {
      installationId: controller.installation.id,
      id: JSON.stringify([
        "token_service",
        instanceId,
        "credential_source",
        namespaceId,
        gitSource.id,
      ]),
    };
    // Read the deployed Installation Client's stable address to catch accidental signer
    // re-keying when changes affect shared custody or the renewal path.
    const signerStorage = {
      installationId: controller.installation.id,
      id: JSON.stringify([
        "token_service",
        instanceId,
        "github_app_client",
        clientId,
        fixtureAppId,
      ]),
    };
    const signerBefore = await store.withValue(signerStorage, async (value) => value);
    const receiptBefore = await store.withValue(sourceStorage, async (value) => JSON.parse(value));
    await store.update(
      sourceStorage,
      JSON.stringify({ ...receiptBefore, expiresAt: new Date(Date.now() + 30_000).toISOString() }),
    );
    const mintsBeforeAPI = github.issuesOfTokens.length;
    const observedLogs: Record<string, unknown>[] = [];
    const logStream = new Writable({
      write(chunk, _encoding, callback) {
        for (const line of String(chunk).split("\n")) {
          if (line.trim().length > 0) {
            observedLogs.push(JSON.parse(line) as Record<string, unknown>);
          }
        }
        callback();
      },
    });
    const renewalLogger = createOccLogger({
      component: "staged-repository-source-admission-test",
      level: "info",
      destination: logStream,
    });
    const startRenewalAPI = async (selected: typeof installation = installation) => {
      // API processes compose their own Driver registrations and share only external custody.
      const apiRuntime = await loadRuntime(selected);
      const apiCompute = apiRuntime.computeDriver;
      assert.ok(apiCompute instanceof KubernetesComputeDriver);
      t.mock.method(apiCompute, "preflight", async () => ({ warnings: [] }));
      const api = await composeProduction(
        {
          mode: "production",
          host: "127.0.0.1",
          databaseUrl: databaseUrl!,
          authBaseURL: "https://console.oce.localhost",
          nativeAdmin: { enabled: false, domain: "agents.oce.localhost" },
          authSecret: "staged-repository-source-admission-secret",
          logger: renewalLogger,
          drivers: withInstallationSecret(apiRuntime, driver),
        },
        { githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock } },
      );
      t.after(() => api.close());
      await api.ready();
      assert.equal((await api.inject({ method: "GET", url: "/readyz" })).statusCode, 200);
      return api;
    };
    const readReceipt = () => store.withValue(sourceStorage, async (value) => JSON.parse(value));
    const firstAPI = await startRenewalAPI();
    await waitFor(
      "the API to mint the due Git token",
      () => github.issuesOfTokens.length === mintsBeforeAPI + 1 || undefined,
    );
    await waitFor("the first Provider update attempt", () => deliveryAttempts === 1 || undefined);
    await firstAPI.close();
    const pending = await readReceipt();
    assert.equal(pending.deliveryPending, true);
    assert.ok(pending.version !== receiptBefore.version);
    assert.ok(pending.credential !== receiptBefore.credential);
    assert.equal(gateway.providers.get(provider.name)?.resourceVersion, provider.resourceVersion);
    assert.equal(github.issuesOfTokens.length, mintsBeforeAPI + 1);

    // A fresh API process retries delivery of exactly the committed replacement.
    const resumedAPI = await startRenewalAPI();
    await waitFor(
      "receipt acknowledged after Provider delivery",
      async () =>
        (deliveryAttempts === 2 && (await readReceipt()).deliveryPending === undefined) ||
        undefined,
    );
    assert.equal((await readReceipt()).version, pending.version);
    assert.ok(observedCredentials.every((value) => value === pending.credential));
    assert.equal(github.issuesOfTokens.length, mintsBeforeAPI + 1);
    assert.equal(
      await store.withValue(signerStorage, async (value) => value === signerBefore),
      true,
    );
    assert.equal(gateway.providers.get(provider.name)?.id, provider.id);
    assert.notEqual(
      gateway.providers.get(provider.name)?.resourceVersion,
      provider.resourceVersion,
    );
    assert.equal(
      (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))?.activeRevisionId,
      agedRevision.id,
    );

    // Use the active first-repository writer, whose admitted binding still permits this shared Source after
    // the aged revision's withdrawal. Control its Gateway readback, as in the detached case.
    const { placedRecipient, sandboxName, modelDelivery, gitEndpoint, target } =
      await attachRecipient(firstRepoPeerRevision, owner, instanceId, provider.name);

    // One API sweep updates the Provider. Failed readiness leaves the fresh committed token due
    // for delivery, but subsequent sweeps must leave the Provider generation undisturbed.
    const mintsBeforeAttached = github.issuesOfTokens.length;
    const attemptsBeforeAttached = deliveryAttempts;
    await store.update(
      sourceStorage,
      JSON.stringify({
        ...(await readReceipt()),
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      }),
    );
    await waitFor(
      "the attached Provider update receipt",
      () => attachedRecipients.get(sandboxName)?.updateReceiptId,
    );
    await waitFor(
      "the attached Provider's first same-version observation",
      () => target.observationReads > 0 || undefined,
    );
    const persisted = await readReceipt();
    const persistedProviderVersion = gateway.providers.get(provider.name)?.resourceVersion;
    assert.equal(persisted.deliveryPending, true);
    assert.notEqual(persisted.version, pending.version);
    assert.equal(
      gateway.providers.get(provider.name)?.config.oce_source_version,
      persisted.version,
    );
    assert.equal(deliveryAttempts, attemptsBeforeAttached + 1);

    // Supervisor readiness still cannot clear pending delivery if Gateway policy omits injection.
    delete gitEndpoint.provider_credentialed;
    target.serving = true;
    await waitFor(
      "two maintenance sweeps to recheck the invalid Repository policy",
      () => target.policyReads >= 2 || undefined,
      20_000,
    );
    assert.equal((await readReceipt()).deliveryPending, true);
    assert.equal(deliveryAttempts, attemptsBeforeAttached + 1);
    gitEndpoint.provider_credentialed = true;
    await waitFor(
      "the current attached Provider observation to clear delivery",
      async () => (await readReceipt()).deliveryPending === undefined || undefined,
    );
    assert.equal((await readReceipt()).version, persisted.version);
    assert.equal(gateway.providers.get(provider.name)?.resourceVersion, persistedProviderVersion);
    assert.equal(deliveryAttempts, attemptsBeforeAttached + 1);
    assert.equal(github.issuesOfTokens.length, mintsBeforeAttached + 1);

    // Pause scheduled delivery after the mint commits, then overlap the real public request.
    async function rotateDuringMaintenance() {
      const expectedDelivery = deliveryAttempts + 1;
      const releaseDelivery = Promise.withResolvers<void>();
      holdNextDelivery = () => releaseDelivery.promise;
      const reachedManualRenewal = Promise.withResolvers<void>();
      const prototype = OCCTokenServiceDriver.prototype as unknown as {
        renewGitHubAppSource(
          source: Parameters<OCCTokenServiceDriver["forceRefresh"]>[0],
          signal: AbortSignal,
          mode: "due" | "forced",
        ): Promise<void>;
      };
      // Observe the joining caller at the owner without replacing its work.
      const renew = prototype.renewGitHubAppSource;
      const observe = t.mock.method(
        prototype,
        "renewGitHubAppSource",
        function (this: OCCTokenServiceDriver, ...args: Parameters<typeof renew>) {
          const [source, , mode] = args;
          const result = renew.apply(this, args);
          if (source.sourceRef.id === gitSource.id && mode === "forced") {
            reachedManualRenewal.resolve();
          }
          return result;
        },
      );
      try {
        await store.update(
          sourceStorage,
          JSON.stringify({
            ...(await readReceipt()),
            deliveryPending: undefined,
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
          }),
        );
        await waitFor(
          "the scheduled Git Provider update",
          () => deliveryAttempts === expectedDelivery || undefined,
        );
        const response = inject("POST", renewalPath, undefined, resumedAPI);
        await Promise.race([
          reachedManualRenewal.promise,
          response.then((result) =>
            assert.fail(`Rotation returned before joining delivery: ${result.statusCode}`),
          ),
        ]);
        releaseDelivery.resolve();
        return await response;
      } finally {
        releaseDelivery.resolve();
        observe.mock.restore();
      }
    }

    const manual = await rotateDuringMaintenance();
    assert.equal(manual.statusCode, 200, manual.body);
    assert.equal(manual.json().data.id, gitSource.id);
    assert.equal(manual.json().data.type, "github-app-installation");
    assert.equal(Object.hasOwn(manual.json().data, "expiresAt"), false);
    const manuallyRenewed = await readReceipt();
    assert.notEqual(manuallyRenewed.version, persisted.version);
    assert.equal(manuallyRenewed.deliveryPending, undefined);
    assert.ok(manuallyRenewed.credential !== persisted.credential);
    assert.equal(github.issuesOfTokens.length, mintsBeforeAttached + 2);
    assert.deepEqual(
      github.issuesOfTokens.at(-1)?.repositoryIds,
      repositories.map(({ repositoryId }) => Number(repositoryId)),
    );
    assert.equal(deliveryAttempts, attemptsBeforeAttached + 2);
    assert.ok(observedCredentials.at(-1) === manuallyRenewed.credential);
    assert.ok((await store.withValue(signerStorage, async (value) => value)) === signerBefore);

    async function rotationAudit(requestId: unknown) {
      assert.equal(typeof requestId, "string");
      return (
        await pool.query(
          `SELECT outcome, details->'__occAuditMetadata'->>'reasonCode' AS reason
           FROM occ.audit_events WHERE resource_id=$1 AND action='openclaw.credential_sources.rotate'
             AND details->'__occAuditMetadata'->>'requestId'=$2
           ORDER BY outcome DESC`,
          [gitSource.id, requestId],
        )
      ).rows;
    }

    // A direct mint commits before delivery fails, so its requester owns the mutation audit.
    failNextDelivery = true;
    const interrupted = await inject("POST", renewalPath, undefined, resumedAPI);
    assert.equal(interrupted.statusCode, 503, interrupted.body);
    assert.deepEqual(await rotationAudit(interrupted.headers["x-request-id"]), [
      { outcome: "success", reason: null },
      { outcome: "failure", reason: "CREDENTIAL_DELIVERY_FAILED" },
    ]);

    // A caller joining a failed scheduled delivery receives no audit credit for its mint.
    const mintsBeforeSharedFailure = github.issuesOfTokens.length;
    const attemptsBeforeSharedFailure = deliveryAttempts;
    failNextDelivery = true;
    const joinedFailure = await rotateDuringMaintenance();
    await resumedAPI.close();
    assert.equal(joinedFailure.statusCode, 503, joinedFailure.body);
    assert.deepEqual(await rotationAudit(joinedFailure.headers["x-request-id"]), [
      { outcome: "failure", reason: "CREDENTIAL_DELIVERY_FAILED" },
    ]);
    assert.equal(github.issuesOfTokens.length, mintsBeforeSharedFailure + 1);
    assert.equal(deliveryAttempts, attemptsBeforeSharedFailure + 1);
    assert.equal((await readReceipt()).deliveryPending, true);

    // Upgrading Read to Write on the draft keeps the narrower running mixed-access revision authorized.
    const firstRepoPeerPath = `${base}/agents/${firstRepoPeerId}`;
    const readUpgraded = await request("PATCH", firstRepoPeerPath, {
      configurationId: config.json().data.id,
      repositoryAccess: selected("write", "write"),
    });
    assert.equal(readUpgraded.statusCode, 200, readUpgraded.body);
    assert.equal(await work(repositoryRemovalWorkKey(firstRepoPeerRevision.id)), undefined);
    const readRestored = await request("PATCH", firstRepoPeerPath, {
      configurationId: config.json().data.id,
      repositoryAccess: selected("read", "write"),
    });
    assert.equal(readRestored.statusCode, 200, readRestored.body);
    assert.equal(await work(repositoryRemovalWorkKey(firstRepoPeerRevision.id)), undefined);

    // A restarted API must apply its current ceiling to each frozen recipient.
    // The same shared token still covers both repositories. The first Agent can still write to the first repository
    // after the Installation disallows writes to the second.
    const firstRepositoryOnly = {
      ...installation,
      repositoryNetworkPolicyCeiling: installation.repositoryNetworkPolicyCeiling.map(
        ({ repository }, index) => ({
          repository,
          access: index === 0 ? ("write" as const) : ("read" as const),
        }),
      ),
    };
    const restrictedRead = await startRenewalAPI(firstRepositoryOnly);
    const stillAllowed = await inject("POST", renewalPath, undefined, restrictedRead);
    assert.equal(stillAllowed.statusCode, 200, stillAllowed.body);
    await restrictedRead.close();

    // Activate the second-repository writer alongside the first-repository writer so both active Agents share the same
    // exact-set GitHub App Source on the Gateway, then verify v1 fail-closed withdrawal semantics:
    // switching Client on one peer pauses shared-Source renewal (logging the blocked recipient)
    // until the Worker detaches the withdrawn Sandbox, after which renewal resumes for the peer.
    const secondRepoPeerId = agents[0];
    assert.ok(secondRepoPeerId);
    const [secondRepoPeerRevision] = await state.read((view) =>
      view.revisions.listRevisions(namespaceId, secondRepoPeerId),
    );
    assert.ok(secondRepoPeerRevision && isNativeStagedRepositoryRevision(secondRepoPeerRevision));
    const secondRepoPeerWorkKey = `agent_revision:${secondRepoPeerRevision.id}:reconcile`;
    await pool.query(
      `UPDATE occ.controller_work SET available_at=clock_timestamp()
       WHERE namespace_id=$1 AND idempotency_key=$2 AND state='queued'`,
      [namespaceId, secondRepoPeerWorkKey],
    );
    const activateWriteWorker = createControllerWorker({
      pool: new pg.Pool({ connectionString: databaseUrl }),
      drivers,
      githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
      pollIntervalMs: 15,
      maxAttempts: 1,
      emit() {},
    });
    try {
      await activateWriteWorker.start();
      await succeed(secondRepoPeerWorkKey);
      assert.equal(
        (await state.read((view) => view.agents.findAgent(namespaceId, secondRepoPeerId)))
          ?.activeRevisionId,
        secondRepoPeerRevision.id,
      );
    } finally {
      await activateWriteWorker.stop();
    }

    const writeSandboxName = runtime.sandboxDriver?.harnessResource?.({
      namespace: placedRecipient,
      revision: secondRepoPeerRevision,
    })?.resourceName;
    assert.ok(writeSandboxName);
    const writeDeployment = secondRepoPeerRevision.credentialDeployment;
    assert.ok(writeDeployment);
    const writeRoutes = narrowOpenShellRepositoryRoutes(
      secondRepoPeerRevision,
      compileOpenShellCredentialPolicy(writeDeployment, undefined, false).credentialRoutes,
    );
    const { idle: writeBaseline, combined: writeLoadedPolicy } =
      openShellRepositoryDeploymentPolicy(
        secondRepoPeerRevision,
        { version: 1, network_policies: secondRepoPeerRevision.sandboxPolicy?.defaults },
        writeRoutes,
      );
    const writeEffectivePolicy = structuredClone(writeLoadedPolicy);
    for (const endpoint of Object.values(asRecord(writeEffectivePolicy.network_policies) ?? {})
      .flatMap((rule) => {
        const list = asRecord(rule)?.endpoints;
        return Array.isArray(list) ? list : [];
      })
      .map(asRecord)) {
      if (endpoint?.credential_binding) {
        endpoint.provider_credentialed = true;
      }
    }
    const writeTarget: AttachedRecipient = {
      sandboxId: randomUUID(),
      sandboxName: writeSandboxName,
      loadedPolicy: writeLoadedPolicy,
      effectivePolicy: writeEffectivePolicy,
      admission: {
        policy_version: 1,
        policy_hash: "b".repeat(64),
        config_revision: "1",
        provider_env_revision: "1",
        state: 2,
      },
      serving: true,
      observationReads: 0,
      policyReads: 0,
    };
    attachedRecipients.set(writeSandboxName, writeTarget);
    gateway.sandboxes.set(writeSandboxName, {
      id: writeTarget.sandboxId,
      name: writeSandboxName,
      workspace,
      labels: {},
      annotations: {
        "openclaw.dev/agent-id": secondRepoPeerRevision.agentId,
        "openclaw.dev/revision-id": secondRepoPeerRevision.id,
      },
      spec: {
        policy: writeBaseline,
        provider_attachment_epoch: randomUUID(),
        providers: [modelDelivery.name, provider.name],
      },
      serviceUrls: {},
      phase: "SANDBOX_PHASE_READY",
      configurationActivated: true,
      configurationAdmission: writeTarget.admission,
      mainProcessInstanceId: randomUUID(),
    });

    const restrictedBoth = await startRenewalAPI(firstRepositoryOnly);
    const attemptsBeforeChange = deliveryAttempts;
    const deniedByCeiling = await inject("POST", renewalPath, undefined, restrictedBoth);
    assert.equal(deniedByCeiling.statusCode, 503, deniedByCeiling.body);
    assert.equal(deliveryAttempts, attemptsBeforeChange);
    assert.ok(
      observedLogs.some(
        (entry) =>
          entry.event === "git-source.delivery-recipient-warning" &&
          entry.revisionId === secondRepoPeerRevision.id &&
          entry.reason === "repository_policy_changed",
      ),
    );
    await restrictedBoth.close();
    assert.equal((await readReceipt()).deliveryPending, true);

    // Restoring the ceiling allows delivery to both running revisions, even after
    // a Sandbox policy change gives the selected Driver a new configuration ID.
    const reconfigured = structuredClone(installation);
    reconfigured.drivers.sandbox.configuration.policy.networkPolicies[0]!.endpoints[0]!.host =
      "reconfigured-baseline.example.test";
    const reconfiguredAPI = await startRenewalAPI(reconfigured);
    const reconfiguredRef = (await loadRuntime(reconfigured)).credentialDeliveryRegistration?.ref;
    assert.ok(reconfiguredRef && secondRepoPeerRevision.credentialDeployment?.driver);
    assert.notEqual(
      reconfiguredRef.configurationId,
      secondRepoPeerRevision.credentialDeployment.driver.configurationId,
    );
    await waitFor(
      "pending renewal delivery to clear after the Driver configuration change",
      async () => (await readReceipt()).deliveryPending === undefined || undefined,
    );
    const attemptsBeforeReconfiguredRotate = deliveryAttempts;
    const reconfiguredRotate = await inject("POST", renewalPath, undefined, reconfiguredAPI);
    await reconfiguredAPI.close();
    assert.equal(reconfiguredRotate.statusCode, 200, reconfiguredRotate.body);
    assert.equal(deliveryAttempts, attemptsBeforeReconfiguredRotate + 1);

    const peerRenewalAPI = await startRenewalAPI();
    await waitFor(
      "pending renewal delivery to clear while both peers are authorized",
      async () => (await readReceipt()).deliveryPending === undefined || undefined,
    );
    const bothPeersRotate = await inject("POST", renewalPath, undefined, peerRenewalAPI);
    assert.equal(bothPeersRotate.statusCode, 200, bothPeersRotate.body);

    // Pre-existing running Write revision whose saved draft narrowed to Read without queued
    // withdrawal work: renewal still refuses fail-closed (503) AND durably queues finite
    // withdrawal idempotently so the Worker detaches the mismatched recipient and authorized
    // peers on the same shared Source recover renewal automatically.
    const secondRepoPeerAgent = await state.read((view) =>
      view.agents.findAgent(namespaceId, secondRepoPeerId),
    );
    assert.ok(secondRepoPeerAgent);
    const narrowedWithoutSave = await state.transact((unit) =>
      unit.agents.updateConfiguration(
        namespaceId,
        secondRepoPeerId,
        secondRepoPeerAgent.configurationId,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        selected("read"),
      ),
    );
    assert.deepEqual(narrowedWithoutSave?.repositoryAccess, selected("read"));
    assert.equal(await work(repositoryRemovalWorkKey(secondRepoPeerRevision.id)), undefined);
    const attemptsBeforeUnqueuedRefusal = deliveryAttempts;
    const logsBeforeUnqueuedRefusal = observedLogs.length;
    const refusedWithoutWithdrawal = await inject("POST", renewalPath, undefined, peerRenewalAPI);
    assert.equal(refusedWithoutWithdrawal.statusCode, 503, refusedWithoutWithdrawal.body);
    assert.equal(deliveryAttempts, attemptsBeforeUnqueuedRefusal);
    assert.ok(
      observedLogs
        .slice(logsBeforeUnqueuedRefusal)
        .some(
          (entry) =>
            entry.event === "git-source.delivery-recipient-warning" &&
            entry.code === "CREDENTIAL_DELIVERY_REFUSED" &&
            entry.namespaceId === namespaceId &&
            entry.agentId === secondRepoPeerId &&
            entry.revisionId === secondRepoPeerRevision.id &&
            entry.reason === "repository_access_revoked",
        ),
    );
    const queuedWriteRemoval = await work(repositoryRemovalWorkKey(secondRepoPeerRevision.id));
    assert.equal(queuedWriteRemoval?.state, "queued");
    const queuedWriteRowsBeforeRetry = await pool.query<{ created_at: Date }>(
      "SELECT created_at FROM occ.controller_work WHERE idempotency_key=$1",
      [repositoryRemovalWorkKey(secondRepoPeerRevision.id)],
    );
    assert.equal(queuedWriteRowsBeforeRetry.rowCount, 1);

    // A second renewal attempt before the Worker settles still refuses fail-closed and stays
    // idempotent (no duplicate withdrawal work created).
    const logsBeforeRepeatedRefusal = observedLogs.length;
    const repeatedRefusal = await inject("POST", renewalPath, undefined, peerRenewalAPI);
    assert.equal(repeatedRefusal.statusCode, 503, repeatedRefusal.body);
    assert.equal(deliveryAttempts, attemptsBeforeUnqueuedRefusal);
    assert.ok(
      observedLogs
        .slice(logsBeforeRepeatedRefusal)
        .some(
          (entry) =>
            entry.event === "git-source.delivery-recipient-warning" &&
            entry.code === "CREDENTIAL_DELIVERY_REFUSED" &&
            entry.namespaceId === namespaceId &&
            entry.agentId === secondRepoPeerId &&
            entry.revisionId === secondRepoPeerRevision.id &&
            entry.reason === "repository_withdrawal_pending",
        ),
    );
    const queuedWriteRowsAfterRetry = await pool.query<{ created_at: Date }>(
      "SELECT created_at FROM occ.controller_work WHERE idempotency_key=$1",
      [repositoryRemovalWorkKey(secondRepoPeerRevision.id)],
    );
    assert.equal(queuedWriteRowsAfterRetry.rowCount, 1);
    assert.equal(
      queuedWriteRowsAfterRetry.rows[0]?.created_at.getTime(),
      queuedWriteRowsBeforeRetry.rows[0]?.created_at.getTime(),
    );

    // Re-adding Write on the draft cannot lift the recorded finite withdrawal on this revision.
    const secondRepoPeerPath = `${base}/agents/${secondRepoPeerId}`;
    const readdedWrite = await request("PATCH", secondRepoPeerPath, {
      configurationId: config.json().data.id,
      repositoryAccess: selected("write"),
    });
    assert.equal(readdedWrite.statusCode, 200, readdedWrite.body);
    const refusedAfterReadd = await inject("POST", renewalPath, undefined, peerRenewalAPI);
    await peerRenewalAPI.close();
    assert.equal(refusedAfterReadd.statusCode, 503, refusedAfterReadd.body);
    assert.equal(deliveryAttempts, attemptsBeforeUnqueuedRefusal);

    const downgradeWorker = createControllerWorker({
      pool: new pg.Pool({ connectionString: databaseUrl }),
      drivers,
      githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
      pollIntervalMs: 15,
      maxAttempts: 1,
      emit() {},
    });
    try {
      await downgradeWorker.start();
      const downgradeRemoval = await succeed(repositoryRemovalWorkKey(secondRepoPeerRevision.id));
      assert.equal(downgradeRemoval.reasonCode, "REPOSITORY_ACCESS_WITHDRAWN");
      assert.ok(
        withdraw.mock.calls.some(
          ({ arguments: [revision, source] }) =>
            revision.id === secondRepoPeerRevision.id && source.id === gitSource.id,
        ),
      );
    } finally {
      await downgradeWorker.stop();
    }
    gateway.sandboxes.delete(writeSandboxName);
    attachedRecipients.delete(writeSandboxName);

    // Once the Worker retires the mismatched recipient, the authorized first-repository writer on the
    // same shared Source recovers scheduled and manual renewal automatically.
    const clientChangeAPI = await startRenewalAPI();
    await waitFor(
      "pending renewal delivery to clear for the authorized first-repository writer",
      async () => (await readReceipt()).deliveryPending === undefined || undefined,
    );
    const authorizedReadRotate = await inject("POST", renewalPath, undefined, clientChangeAPI);
    assert.equal(authorizedReadRotate.statusCode, 200, authorizedReadRotate.body);

    // Save-time Client switch also queues durable withdrawal immediately and pauses renewal
    // until the Worker detaches the withdrawn Sandbox.
    const switchedClient = await request("PATCH", firstRepoPeerPath, {
      configurationId: config.json().data.id,
      repositoryAccess: { ...selected("read", "write"), githubAppClientId: namespaceClientId },
    });
    assert.equal(switchedClient.statusCode, 200, switchedClient.body);
    assert.equal((await work(repositoryRemovalWorkKey(firstRepoPeerRevision.id)))?.state, "queued");
    const attemptsBeforeClientSwitch = deliveryAttempts;
    const logsBeforeClientSwitch = observedLogs.length;
    const refusedAfterClientSwitch = await inject("POST", renewalPath, undefined, clientChangeAPI);
    await clientChangeAPI.close();
    assert.equal(refusedAfterClientSwitch.statusCode, 503, refusedAfterClientSwitch.body);
    assert.equal(deliveryAttempts, attemptsBeforeClientSwitch);
    assert.ok(
      observedLogs
        .slice(logsBeforeClientSwitch)
        .some(
          (entry) =>
            entry.event === "git-source.delivery-recipient-warning" &&
            entry.code === "CREDENTIAL_DELIVERY_REFUSED" &&
            entry.namespaceId === namespaceId &&
            entry.agentId === firstRepoPeerId &&
            entry.revisionId === firstRepoPeerRevision.id &&
            entry.reason === "repository_withdrawal_pending",
        ),
    );

    const lifecycleWorker = createControllerWorker({
      pool: new pg.Pool({ connectionString: databaseUrl }),
      drivers,
      githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
      pollIntervalMs: 15,
      maxAttempts: 1,
      emit() {},
    });
    try {
      await lifecycleWorker.start();
      const readClientRemoval = await succeed(repositoryRemovalWorkKey(firstRepoPeerRevision.id));
      assert.equal(readClientRemoval.reasonCode, "REPOSITORY_ACCESS_WITHDRAWN");
      assert.ok(
        withdraw.mock.calls.some(
          ({ arguments: [revision, source] }) =>
            revision.id === firstRepoPeerRevision.id && source.id === gitSource.id,
        ),
      );
    } finally {
      await lifecycleWorker.stop();
    }
    gateway.sandboxes.delete(sandboxName);
    attachedRecipients.delete(sandboxName);

    // Save-time Write -> Read downgrade on an active Write revision queues withdrawal immediately.
    const stopWritePeer = await request("POST", `${secondRepoPeerPath}/stop`);
    assert.equal(stopWritePeer.statusCode, 202, stopWritePeer.body);
    assert.equal(
      (
        await state.transact((unit) =>
          unit.agents.compareAndClearActiveRevision(
            namespaceId,
            secondRepoPeerId,
            secondRepoPeerRevision.id,
          ),
        )
      )?.activeRevisionId,
      undefined,
    );
    const redeployedWrite = await request("POST", `${secondRepoPeerPath}/deploy`, {});
    assert.equal(redeployedWrite.statusCode, 202, redeployedWrite.body);
    const redeployedWriteId: string = redeployedWrite.json().data.id;
    assert.equal(
      (
        await state.transact((unit) =>
          unit.agents.compareAndSetActiveRevision(
            namespaceId,
            secondRepoPeerId,
            undefined,
            redeployedWriteId,
          ),
        )
      )?.activeRevisionId,
      redeployedWriteId,
    );
    const downgradedAtSave = await request("PATCH", secondRepoPeerPath, {
      configurationId: config.json().data.id,
      repositoryAccess: selected("read"),
    });
    assert.equal(downgradedAtSave.statusCode, 200, downgradedAtSave.body);
    assert.equal((await work(repositoryRemovalWorkKey(redeployedWriteId)))?.state, "queued");

    // An exact-Namespace Client participates in the same ordinary Agent deployment path;
    // the already-enrolled Installation Client's Source cannot satisfy this distinct pin.
    const mintsBeforeScopedDeployment = github.issuesOfTokens.length;
    const scopedAgent = await request("POST", `${base}/agents`, {
      name: `Namespace-scoped GitHub App ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
      repositoryAccess: { ...selected("write"), githubAppClientId: namespaceClientId },
    });
    assert.equal(scopedAgent.statusCode, 201, scopedAgent.body);
    assert.equal(github.issuesOfTokens.length, mintsBeforeScopedDeployment);
    const scopedDeployment = await request(
      "POST",
      `${base}/agents/${scopedAgent.json().data.id}/deploy`,
      {},
    );
    assert.equal(scopedDeployment.statusCode, 202, scopedDeployment.body);
    assert.equal(github.issuesOfTokens.length, mintsBeforeScopedDeployment + 1);
    const scopedRevision = await state.read((view) =>
      view.revisions.findRevision(
        namespaceId,
        scopedAgent.json().data.id,
        scopedDeployment.json().data.id,
      ),
    );
    assert.ok(scopedRevision?.sandboxPolicy?.repositoryNetworkPolicy);
    const scopedPolicy = scopedRevision.credentialDeployment;
    assert.ok(scopedPolicy);
    const scopedBinding = scopedPolicy.bindings.find(
      ({ consumer }) => consumer.kind === "repository",
    );
    assert.ok(scopedBinding);
    const secondRepository = repositories[1]!;
    const scopedPublication = [publicationRequest(secondRepository.repository)];
    assert.deepEqual(
      scopedPolicy.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
      [...repositories.map(({ repository }) => metadataRequest(repository)), ...scopedPublication],
    );
    assert.deepEqual(
      scopedPolicy.injectionPolicies
        .find(({ bindingRef }) => bindingRef === scopedBinding.bindingRef)
        ?.allowedRequests.filter(({ host }) => host === "api.github.com"),
      scopedPublication.map((request) => ({
        ...request,
        presentation: { header: "authorization" },
      })),
    );
    assert.notEqual(scopedBinding.sourceRef.id, gitSource.id);
    const scopedSource = await request(
      "GET",
      `${base}/credential-sources/${scopedBinding.sourceRef.id}`,
    );
    assert.equal(scopedSource.statusCode, 200, scopedSource.body);
    assert.equal(scopedSource.json().data.namespaceId, namespaceId);
    assert.equal(scopedSource.json().data.clientId, namespaceClientId);
    assert.deepEqual(scopedSource.json().data.scope.repositories, gitSource.scope.repositories);

    // OpenClaw selecting only the second repository must mint an exact one-repository Source
    // instead of reusing the wider two-repository Source, preserving least privilege and PR creation.
    const openClawConfiguration = await request("POST", `${base}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    });
    assert.equal(openClawConfiguration.statusCode, 201, openClawConfiguration.body);
    const openClawModel = await request("POST", `${base}/credential-sources`, {
      name: "OpenClaw model",
      type: "static",
      config: { provider_preset: "openai" },
      secret: randomUUID(),
    });
    assert.equal(openClawModel.statusCode, 201, openClawModel.body);
    const openClawDraft = {
      name: "Dedicated OpenClaw Contributor",
      configurationId: openClawConfiguration.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: openClawModel.json().data.id },
      credentialSources: [{ sourceId: openClawModel.json().data.id }],
      repositoryAccess: {
        defaultProfile: "github-repository",
        githubAppClientId: namespaceClientId,
        repositories: [{ repositoryRef: secondRepository.repositoryRef, access: "write" }],
      },
    };
    const mintsBeforeOpenClaw = github.issuesOfTokens.length;
    // The regular Agent API accepts Dedicated OpenClaw without compiled image approval.
    const openClaw = await request("POST", `${base}/agents`, openClawDraft);
    assert.equal(openClaw.statusCode, 201, openClaw.body);
    const deployment = await request(
      "POST",
      `${base}/agents/${openClaw.json().data.id}/deploy`,
      {},
    );
    assert.equal(deployment.statusCode, 202, deployment.body);
    const revision = await state.read((view) =>
      view.revisions.findRevision(namespaceId, openClaw.json().data.id, deployment.json().data.id),
    );
    assert.ok(revision && isNativeStagedRepositoryRevision(revision));
    assert.equal(revision.harness.id, "openclaw");
    const policy = revision.credentialDeployment;
    assert.ok(policy);
    assert.equal(
      policy.bindings.find(({ consumer }) => consumer.kind === "model")?.sourceRef.id,
      openClawModel.json().data.id,
    );
    const git = policy.bindings.find(({ consumer }) => consumer.kind === "repository");
    assert.ok(git);
    assert.notEqual(git.sourceRef.id, scopedBinding.sourceRef.id);
    assert.equal(github.issuesOfTokens.length, mintsBeforeOpenClaw + 1);
    const openClawSource = await request("GET", `${base}/credential-sources/${git.sourceRef.id}`);
    assert.equal(openClawSource.statusCode, 200, openClawSource.body);
    assert.deepEqual(openClawSource.json().data.scope.repositories, [
      {
        repositoryId: secondRepository.repositoryId,
        repository: secondRepository.repository,
      },
    ]);
    assert.deepEqual(revision.sandboxPolicy?.repositoryNetworkPolicy?.grants, [
      { repository: secondRepository.repository, access: "write" },
    ]);
    const gitRoutes = policy.injectionPolicies.find(
      ({ bindingRef }) => bindingRef === git.bindingRef,
    );
    assert.ok(gitRoutes);
    assert.ok(gitRoutes.allowedRequests.every(({ binary }) => binary !== "/usr/local/bin/node"));
    assert.deepEqual(
      gitRoutes.allowedRequests.filter(({ host }) => host === "github.com"),
      policy.networkAccessPolicy.allowed
        .filter(({ host }) => host === "github.com")
        .map((request) => ({ ...request, presentation: { header: "authorization" } })),
    );
    assert.deepEqual(
      gitRoutes.allowedRequests.filter(({ host }) => host === "api.github.com"),
      scopedPublication.map((request) => ({
        ...request,
        presentation: { header: "authorization" },
      })),
    );
    assert.deepEqual(
      policy.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
      [metadataRequest(secondRepository.repository), ...scopedPublication],
    );
    assert.deepEqual(
      new Set(
        gitRoutes.allowedRequests
          .filter(({ host }) => host === "github.com")
          .map(({ requestPolicy }) => `${requestPolicy?.method} ${requestPolicy?.path}`),
      ),
      new Set([
        `GET /${secondRepository.repository}.git/info/refs`,
        `POST /${secondRepository.repository}.git/git-upload-pack`,
        `POST /${secondRepository.repository}.git/git-receive-pack`,
      ]),
    );
    // A peer Agent requesting the exact same one-repository scope reuses that exact Source.
    const openClawPeer = await request("POST", `${base}/agents`, {
      ...openClawDraft,
      name: "Dedicated OpenClaw Exact Peer",
    });
    assert.equal(openClawPeer.statusCode, 201, openClawPeer.body);
    const mintsBeforePeer = github.issuesOfTokens.length;
    const peerDeploy = await request(
      "POST",
      `${base}/agents/${openClawPeer.json().data.id}/deploy`,
      {},
    );
    assert.equal(peerDeploy.statusCode, 202, peerDeploy.body);
    assert.equal(github.issuesOfTokens.length, mintsBeforePeer);
    const peerRevision = await state.read((view) =>
      view.revisions.findRevision(
        namespaceId,
        openClawPeer.json().data.id,
        peerDeploy.json().data.id,
      ),
    );
    assert.equal(
      peerRevision?.credentialDeployment?.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      )?.sourceRef.id,
      git.sourceRef.id,
    );

    const fullRepositoryPolicy = scopedRevision.sandboxPolicy.repositoryNetworkPolicy;
    // The wider Source is valid, but importing the other Agent's valid two-repository
    // policy into this revision must still be refused by the database under the application role.
    await assert.rejects(
      () =>
        insertAlteredRevision(
          revision,
          ["sandbox_policy", "repositoryNetworkPolicy"],
          fullRepositoryPolicy,
        ),
      { code: "23514", where: /guard_sandbox_repository_policy_revision/ },
    );

    // This Agent covers the full Source and can write to the target. The Namespace
    // limits PRs to Read independently of the token's verified PR Write permission.
    const limitedBase = `/namespaces/${otherNamespaceId}`;
    const limitedConfiguration = await request("POST", `${limitedBase}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("openclaw", "gpt-4.1"),
    });
    assert.equal(limitedConfiguration.statusCode, 201, limitedConfiguration.body);
    const limitedModel = await request("POST", `${limitedBase}/credential-sources`, {
      name: "OpenClaw model for API-limited repository",
      type: "static",
      config: { provider_preset: "openai" },
      secret: randomUUID(),
    });
    assert.equal(limitedModel.statusCode, 201, limitedModel.body);
    const limitedAgent = await request("POST", `${limitedBase}/agents`, {
      ...openClawDraft,
      name: "Contributor with Namespace PR Read limit",
      configurationId: limitedConfiguration.json().data.id,
      harnessAuth: { method: "credential_source", sourceId: limitedModel.json().data.id },
      credentialSources: [{ sourceId: limitedModel.json().data.id }],
      repositoryAccess: { ...selected("write"), githubAppClientId: foreignClientId },
    });
    assert.equal(limitedAgent.statusCode, 201, limitedAgent.body);
    const limitedAgentId = limitedAgent.json().data.id;
    const limitedDeploy = await request(
      "POST",
      `${limitedBase}/agents/${limitedAgentId}/deploy`,
      {},
    );
    assert.equal(limitedDeploy.statusCode, 202, limitedDeploy.body);
    const limitedRevision = await state.read((view) =>
      view.revisions.findRevision(otherNamespaceId, limitedAgentId, limitedDeploy.json().data.id),
    );
    assert.ok(limitedRevision && isNativeStagedRepositoryRevision(limitedRevision));
    assert.deepEqual(
      limitedRevision.sandboxPolicy?.repositoryNetworkPolicy?.grants,
      fullRepositoryPolicy.grants,
    );
    const limitedPolicy = limitedRevision.credentialDeployment;
    const limitedGit = limitedPolicy?.bindings.find(
      ({ consumer }) => consumer.kind === "repository",
    );
    assert.ok(limitedPolicy && limitedGit);
    const limitedSource = await request(
      "GET",
      `${limitedBase}/credential-sources/${limitedGit.sourceRef.id}`,
    );
    assert.equal(limitedSource.statusCode, 200, limitedSource.body);
    assert.deepEqual(limitedSource.json().data.scope.repositories, gitSource.scope.repositories);
    // The only writable repository disallows publication, so omit PR permission.
    assert.deepEqual(limitedSource.json().data.scope.permissions, {
      contents: "write",
      metadata: "read",
    });
    const limitedRequests = limitedPolicy.injectionPolicies.find(
      ({ bindingRef }) => bindingRef === limitedGit.bindingRef,
    )?.allowedRequests;
    assert.ok(limitedRequests);
    assert.ok(
      limitedRequests.some(
        ({ host, requestPolicy }) =>
          host === "github.com" &&
          requestPolicy?.method === "POST" &&
          requestPolicy.path === `/${secondRepository.repository}.git/git-receive-pack`,
      ),
    );
    assert.ok(limitedRequests.every(({ host }) => host !== "api.github.com"));
    assert.deepEqual(
      limitedPolicy.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
      fullRepositoryPolicy.grants.map(({ repository }) => metadataRequest(repository)),
    );

    const retiringClient = await registerScopedClient("Retiring GitHub App", namespaceId);
    assert.equal(retiringClient.statusCode, 201, retiringClient.body);
    const retiringClientId: string = retiringClient.json().data.id;
    const receiptWritesBeforeRetirement = core.calls.createNamespacedSecret;
    const mintsBeforeRetirement = github.issuesOfTokens.length;
    const retirement = await pool.connect();
    let enrollment: Promise<Awaited<ReturnType<typeof request>>> | undefined;
    try {
      // Hold the retirement update open so enrollment can read the previously ready Client
      // and mint against it. Synchronize on PostgreSQL's wait before committing retirement.
      await retirement.query("BEGIN");
      const held = await retirement.query(
        `SELECT pg_backend_pid() AS pid FROM occ.oauth_clients
         WHERE id=$1 AND cleanup_after IS NULL FOR UPDATE`,
        [retiringClientId],
      );
      assert.equal(held.rowCount, 1);
      await retirement.query("UPDATE occ.oauth_clients SET cleanup_after=now() WHERE id=$1", [
        retiringClientId,
      ]);
      enrollment = Promise.resolve(
        request("POST", `${base}/credential-sources`, {
          ...sourceInput,
          name: "Enrollment racing Client retirement",
          clientId: retiringClientId,
        }),
      );
      await waitFor("Source enrollment to wait on Client retirement", async () => {
        const blocked = await pool.query(
          "SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [held.rows[0].pid],
        );
        return blocked.rowCount ? true : undefined;
      });
      assert.equal(github.issuesOfTokens.length, mintsBeforeRetirement + 1);
      await retirement.query("COMMIT");
    } catch (error) {
      await retirement.query("ROLLBACK");
      throw error;
    } finally {
      retirement.release();
      if (enrollment) {
        await Promise.allSettled([enrollment]);
      }
    }
    const refusedEnrollment = await enrollment;
    assert.equal(refusedEnrollment.statusCode, 409, refusedEnrollment.body);
    assert.equal(core.calls.createNamespacedSecret, receiptWritesBeforeRetirement);
    assert.equal(github.trace.at(-1)?.method, "DELETE");
    assert.equal(github.trace.at(-1)?.target, "/installation/token");
    assert.equal(github.trace.at(-1)?.tokenIndex, github.issuesOfTokens.at(-1)?.index);
    assert.equal(
      (
        await pool.query("SELECT 1 FROM occ.credential_sources WHERE github_app_client_id=$1", [
          retiringClientId,
        ])
      ).rowCount,
      0,
    );

    // New admissions use the exact deployment permission map. Two readers share
    // one new token without broadening either reader to the existing writer scope.
    const mintsBeforeReaders = github.issuesOfTokens.length;
    const pendingReaders: string[] = [];
    const readers: string[] = [];
    for (let index = 0; index < 2; index++) {
      const created = await request("POST", `${base}/agents`, {
        name: `New reader ${randomUUID()}`,
        configurationId: config.json().data.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: modelSource.id },
        credentialSources: [{ sourceId: modelSource.id }],
        repositoryAccess: selected("read"),
      });
      assert.equal(created.statusCode, 201, created.body);
      const id = created.json().data.id;
      const deployed = await request("POST", `${base}/agents/${id}/deploy`, {});
      assert.equal(deployed.statusCode, 202, deployed.body);
      const revision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, id, deployed.json().data.id),
      );
      pendingReaders.push(deployed.json().data.id);
      const readerSource = revision?.credentialSources?.find(
        (item) => item.sourceType === "github-app-installation",
      )?.sourceId;
      assert.ok(readerSource);
      readers.push(readerSource);
    }
    assert.ok(readers[0]);
    assert.notEqual(readers[0], gitSourceId);
    assert.equal(readers[0], readers[1]);
    assert.equal(github.issuesOfTokens.length, mintsBeforeReaders + 1);
    assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
      metadata: "read",
      contents: "read",
    });
    // Queued deployment work protects the Source even before the first activation.
    async function sweepReaders(expectedStatus: number) {
      // PostgreSQL now() can be a fraction of a millisecond ahead of the sweep's cutoff.
      const reserved = await pool.query(
        "UPDATE occ.credential_sources SET git_cleanup_after='epoch' WHERE id=$1 AND git_cleanup_after IS NOT NULL",
        [readers[0]],
      );
      assert.equal(reserved.rowCount, 1);
      await nativeController.cleanupDeploymentSources();
      const response = await request("GET", `${base}/credential-sources/${readers[0]}`);
      assert.equal(response.statusCode, expectedStatus, response.body);
    }
    await sweepReaders(200);
    // Settle two failed deployments individually. The last outstanding job
    // protects the shared token even when neither Agent reached activation.
    for (const [index, id] of pendingReaders.entries()) {
      const settled = await pool.query(
        `UPDATE occ.controller_work SET state='failed_permanent',
        completed_at=now(),reason_code='DEPENDENCY_UNAVAILABLE',updated_at=now()
        WHERE revision_id=$1 AND state='queued'`,
        [id],
      );
      assert.equal(settled.rowCount, 1);
      await sweepReaders(index === 0 ? 200 : 404);
    }

    await checkLostRegistrationReply(app, owner, creatorHeaders, sourceInput);

    await t.test(
      "a known GitHub Source rollback revokes exactly the newly issued token",
      async () => {
        const name = "GitHub Source with failed private storage";
        const minted = github.issuesOfTokens.length;
        const issuerStart = github.trace.length;
        core.failureCodes.createNamespacedSecret.push(403);
        const result = await creatorRequest("POST", `${base}/credential-sources`, {
          ...sourceInput,
          name,
        });
        assert.equal(result.statusCode, 503);
        assert.equal(github.issuesOfTokens.length, minted + 1);
        const revocations = github.trace
          .slice(issuerStart)
          .filter(({ method, target }) => method === "DELETE" && target === "/installation/token");
        assert.equal(revocations.length, 1);
        assert.equal(revocations[0]?.tokenIndex, github.issuesOfTokens.at(-1)?.index);
        assert.equal(
          await state.read(async ({ credentialSources }) =>
            (await credentialSources.listCredentialSources(namespaceId)).some(
              (source) => source.name === name,
            ),
          ),
          false,
        );
      },
    );

    // Source-backed authorization still uses finite installation credentials. Cross the issuer
    // receipt's expiry after the Worker has shut down so only custody resolution sees this clock.
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(creatorCredential.expiresAt) + 1 });
    try {
      await assert.rejects(
        () => owner.resolveCredential(creatorTokenSource, t.signal),
        /GitHub App Source credential has expired/,
      );
    } finally {
      t.mock.timers.reset();
    }
  };
}

test(
  "refuses and revokes out-of-ceiling GitHub App Sources without persisting ready custody",
  {
    skip: databaseUrl ? false : "Set OCC_TEST_DATABASE_URL to a migrated PostgreSQL fixture.",
  },
  async (t) => {
    const { controller, createApp, inject, principal, state, pool } = await createPostgresAgentApp(
      t,
      {
        label: "staged-repository-ceiling-refusal",
        authSecret: "staged-repository-ceiling-refusal-secret",
        requestAudit: true,
        controllerOptions: {
          ...installationControllerOptions(undefined),
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
        },
      },
    );
    await controller.applyIAMConfiguration();
    const createdNamespace = await inject("POST", "/namespaces", {
      name: `Ceiling ${randomUUID()}`,
    });
    assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
    const namespaceId: string = createdNamespace.json().data.id;
    t.after(() => settleNamespaceWork([namespaceId]));
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    const { core, driver } = useInstallationSecretDriver(controller);
    const store = driver.privateSecrets;
    assert.ok(store);

    const permissions = {
      metadata: "read",
      contents: "read",
    };
    const registryPath = join(
      await temporaryDirectory(t, "occ-git-ceiling-registry-"),
      "registry.json",
    );
    const backend = {
      id: "repository-ceiling-github",
      type: "github" as const,
      configuration: { registryPath },
      drivers: { repo: "repository-ceiling-policy" },
    };
    // Both registry entries use short repository names; the Installation ceiling pins "app"
    // to org-a/app and omits "other" entirely.
    await writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        backendId: backend.id,
        providerInstanceId: "repository-ceiling-provider",
        appId: fixtureAppId,
        githubInstallationId: fixtureInstallationId,
        maximumDurationSeconds: 600,
        repositories: ["app", "other"].map((name) => ({
          repository: name,
          repositoryRef: name,
          namespaces: [
            {
              namespaceId,
              profiles: ["github-repository"],
              nativeGit: "v1",
              permissions,
            },
          ],
        })),
      }),
      { mode: 0o644 },
    );

    // The GitHub App installation genuinely belongs to org-b, so GET /app/installations reports
    // account.login "org-b" and minting "app"/"other" returns org-b/app and org-b/other.
    const clock = createControlledClock();
    const tls = await createTlsMaterial(t);
    const expectedRepositoryIds: string[] = [fixtureRepositoryId, "74"];
    const github = createGitHubProtocol({
      clock,
      repository: "org-b/app",
      repositoryId: fixtureRepositoryId,
      expectedRepositoryIds,
      additionalRepositories: [{ repository: "org-b/other", repositoryId: "74" }],
      additionalPermissions: [permissions],
    });
    let handleIssuer = github.handleRequest;
    const apiOrigin = await listen(
      t,
      createServer(tls, (req, res) => handleIssuer(req, res)),
    );

    const curl = {
      binary: "/usr/bin/curl",
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
    };
    const installation = {
      ...buildSandboxInstallation(),
      iam: defaultUsersIAM(),
      sandboxNetworkPolicyCeiling: [
        {
          id: "model",
          binary: OPEN_SHELL_CODEX_BINARIES[0]!,
          host: "chatgpt.com",
          ports: [{ from: 443, to: 443 }],
        },
        { id: "repository-metadata", ...curl },
      ],
      repositoryNetworkPolicyCeiling: [{ repository: "org-a/app", access: "read" as const }],
      runtime: { nativeWorkerSupport: "custom-image" },
    };
    installation.drivers.compute.configuration.images = {
      ...installation.drivers.compute.configuration.images,
      gateway: fixtureRelease.gateway,
      agent: fixtureRelease.agent,
    };
    const sandboxConfiguration = installation.drivers.sandbox.configuration;
    sandboxConfiguration.integrationMode = "service";
    sandboxConfiguration.kubernetes.sandboxDataMount.mountPath = "/sandbox/oce/workspace";
    sandboxConfiguration.policy.networkPolicies[0]!.endpoints[0]!.host = "baseline.example.test";
    Object.assign(installation.drivers, {
      token_service: { id: "occ", configuration: {} },
    });
    installation.drivers.compute.id = controller.selectedDriver("compute").id;
    Reflect.deleteProperty(installation.drivers.compute.configuration.network, "gatewayClients");
    Object.assign(installation.drivers.compute.configuration.network, {
      pluginStatusProxySourceCidrs: ["127.0.0.1/32"],
    });
    Object.assign(installation.drivers.compute.configuration, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    const workspace = core.addNamespace(namespaceId);
    const namespaceObject = core.namespaces.get(workspace);
    assert.ok(namespaceObject);
    Object.assign(namespaceObject, { apiVersion: "v1", kind: "Namespace" });
    const gatewayClient = workspaceGatewayClient([
      {
        id: "controlled-ceiling-workspace",
        name: workspace,
        labels: {
          "app.kubernetes.io/managed-by": "openclaw-enterprise",
          "openclaw.dev/namespace-id": namespaceId,
        },
      },
    ]);
    const runtime = await loadInstallationFile(
      t,
      {
        ...installation,
        backend: [...installation.backend, backend],
        repository: { id: backend.drivers.repo, configuration: { sessionDurationSeconds: 600 } },
      },
      {
        createOpenShellBackend: (definition) =>
          createOpenShellBackend(definition, { gatewayClient }),
      },
    );
    assert.ok(runtime?.repositoryRegistry && runtime.repositoryAdmission);
    const delivery = credentialSourceDeliveryBinding(runtime);
    assert.ok(delivery);
    const nativeController = OpenClawController.forInstallation(
      controller.installation,
      {
        state,
        ...installationControllerOptions(runtime.installation, runtime.repositoryRegistry),
        credentialSourceDelivery: delivery,
        namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
        backends: runtime.installation.backend,
      },
      runtime.repositoryAdmission,
    );
    for (const capability of ["iam", "configuration", "secret"] as const) {
      const selected = controller.selectedDriver(capability);
      nativeController.registerDriver(selected);
      nativeController.selectDriver(capability, selected.id);
    }
    nativeController.registerDriver(runtime.computeDriver);
    nativeController.selectDriver("compute", runtime.computeDriver.id);
    installSelectedSandboxDrivers(nativeController, runtime);
    // Wire TokenService through the real composition helper so installation.repositoryNetworkPolicyCeiling
    // flows through the production path into OCCTokenServiceDriver.
    await seedTokenServiceStoreIdentity(pool, store, controller.installation.id, driver.id);
    const owner = await installTokenServiceDriver(
      nativeController,
      { ...runtime, secretDriver: driver },
      state,
      { githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock } },
    );
    assert.ok(owner);
    const app = createApp(nativeController);
    const request = (
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      url: string,
      body?: unknown,
    ) => inject(method, url, body, app);

    const appKey = github.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const client = await request("POST", "/credential-clients", {
      kind: "github-app",
      displayName: "GitHub App on org-b",
      appId: fixtureAppId,
      privateKey: appKey,
    });
    assert.equal(client.statusCode, 201, client.body);
    const clientId: string = client.json().data.id;

    const modelSource = await owner.createSource(
      {
        type: "oauth2-refresh-token",
        namespaceId,
        name: "Codex account",
        consent: {
          kind: "builtin_codex",
          ownerPrincipalId: principal.id,
          account: {
            accountId: "fixture-ceiling-model-account",
            planType: "plus",
            isFedramp: false,
          },
        },
        grant: {
          accessToken: randomUUID(),
          refreshToken: randomUUID(),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          requestedScopes: ["openid"],
          grantedScopes: ["openid"],
        },
      },
      t.signal,
    );
    const config = await request("POST", `${base}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-4.1"),
    });
    assert.equal(config.statusCode, 201, config.body);

    const agent = await request("POST", `${base}/agents`, {
      name: `Owner mismatch ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
      repositoryAccess: {
        githubAppClientId: clientId,
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: "app", access: "read" }],
      },
    });
    assert.equal(agent.statusCode, 201, agent.body);
    const agentId: string = agent.json().data.id;

    // Deployment qualifies short name "app" with the ceiling owner "org-a/app", checks
    // GET /app/installations, sees account "org-b", and refuses with 409 before POST /access_tokens.
    const secretCreatesBeforeDeploy = core.calls.createNamespacedSecret;
    const deploy = await request("POST", `${base}/agents/${agentId}/deploy`, {});
    assert.equal(deploy.statusCode, 409, deploy.body);
    assert.equal(deploy.json().error.code, "RESOURCE_CONFLICT");
    assert.equal(
      github.trace.filter(
        ({ method, target }) =>
          method === "GET" && target === `/app/installations/${fixtureInstallationId}`,
      ).length,
      1,
    );
    assert.equal(github.issuesOfTokens.length, 0);
    assert.equal(
      github.trace.filter(
        ({ method, target }) => method === "DELETE" && target === "/installation/token",
      ).length,
      0,
    );
    assert.equal(core.calls.createNamespacedSecret, secretCreatesBeforeDeploy);
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM occ.credential_sources WHERE namespace_id=$1 AND type='github-app-installation'",
          [namespaceId],
        )
      ).rowCount,
      0,
    );
    assert.deepEqual(
      await state.read((view) => view.revisions.listRevisions(namespaceId, agentId)),
      [],
    );

    // Direct Source enrollment enforces the same pre-issuance check: org-b/app is refused with 409
    // before POST /access_tokens, and "other" (absent from ceiling) fails before any GitHub call.
    const directOwnerMismatch = await request("POST", `${base}/credential-sources`, {
      name: "Direct org-b app",
      type: "github-app-installation",
      clientId,
      repositoryRefs: ["app"],
    });
    assert.equal(directOwnerMismatch.statusCode, 409, directOwnerMismatch.body);
    assert.equal(directOwnerMismatch.json().error.code, "RESOURCE_CONFLICT");
    assert.equal(github.issuesOfTokens.length, 0);
    assert.equal(core.calls.createNamespacedSecret, secretCreatesBeforeDeploy);

    const traceCountBeforeOutsideCeiling = github.trace.length;
    const directOutsideCeiling = await request("POST", `${base}/credential-sources`, {
      name: "Direct outside ceiling",
      type: "github-app-installation",
      clientId,
      repositoryRefs: ["other"],
    });
    assert.equal(directOutsideCeiling.statusCode, 409, directOutsideCeiling.body);
    assert.equal(github.trace.length, traceCountBeforeOutsideCeiling);
    assert.equal(github.issuesOfTokens.length, 0);
    assert.equal(
      (
        await pool.query(
          "SELECT 1 FROM occ.credential_sources WHERE namespace_id=$1 AND type='github-app-installation'",
          [namespaceId],
        )
      ).rowCount,
      0,
    );

    const sourceRequest = {
      type: "github-app-installation" as const,
      namespaceId,
      credentialClientId: clientId,
      deployment: false,
      scope: {
        appId: fixtureAppId,
        installationId: fixtureInstallationId,
        repositories: [{ repository: "org-a/app" }],
        permissions,
      },
    };
    // A direct caller cannot invent an ID to bypass the owner lookup or exceed the Namespace grant.
    for (const scope of [
      {
        ...sourceRequest.scope,
        repositories: [{ repository: "org-a/app", repositoryId: fixtureRepositoryId }],
      },
      { ...sourceRequest.scope, permissions: { ...permissions, contents: "write" } },
    ]) {
      await assert.rejects(
        owner.createSource({ ...sourceRequest, name: "Unapproved scope", scope }, t.signal),
        { name: "TokenServiceSourceInputError" },
      );
    }
    assert.equal(github.trace.length, traceCountBeforeOutsideCeiling);

    // Defense-in-depth: if GET /app/installations matches the pinned ceiling owner "org-a" but
    // POST /access_tokens unexpectedly returns "org-b/app", TokenService rejects the token and
    // attempts best-effort revocation without persisting custody—even if revocation fails.
    const instanceId = nativeController.currentTokenServiceInstanceId();
    for (const revokeStatus of [204, 500]) {
      const unexpectedGithub = createGitHubProtocol({
        clock,
        repository: "org-a/app",
        repositoryId: fixtureRepositoryId,
        expectedRepositoryIds: [fixtureRepositoryId],
        additionalPermissions: [permissions],
        revokeStatus,
        tokenResponse(packet) {
          const [first, ...rest] = packet.repositories;
          assert.ok(first);
          return {
            ...packet,
            repositories: [{ ...first, full_name: "org-b/app" }, ...rest],
          };
        },
      });
      handleIssuer = unexpectedGithub.handleRequest;
      const unexpectedOwner = new OCCTokenServiceDriver(
        owner.id,
        controller.installation.id,
        store,
        instanceId,
        state,
        undefined,
        undefined,
        { apiOrigin, ca: tls.ca, clock },
        {
          registry: runtime.repositoryRegistry,
          repositoryNetworkPolicyCeiling: [{ repository: "org-a/app", access: "read" }],
        },
      );
      await assert.rejects(
        () =>
          unexpectedOwner.createSource(
            {
              ...sourceRequest,
              name: `Unexpected repo reply ${revokeStatus}`,
            },
            t.signal,
          ),
        /did not issue a usable installation token/,
      );
      handleIssuer = github.handleRequest;
      assert.equal(unexpectedGithub.issuesOfTokens.length, 1);
      const revocations = unexpectedGithub.trace.filter(
        ({ method, target }) => method === "DELETE" && target === "/installation/token",
      );
      assert.equal(revocations.length, 1);
      assert.equal(revocations[0]?.tokenIndex, unexpectedGithub.issuesOfTokens[0]?.index);
      assert.equal(core.calls.createNamespacedSecret, secretCreatesBeforeDeploy);
      assert.equal(
        (
          await pool.query(
            "SELECT 1 FROM occ.credential_sources WHERE namespace_id=$1 AND type='github-app-installation'",
            [namespaceId],
          )
        ).rowCount,
        0,
      );
    }

    // Helper to compose an API controller + TokenService with a specific Installation ceiling.
    const composeForCeiling = async (
      repositoryNetworkPolicyCeiling: readonly { repository: string; access: "read" | "write" }[],
    ) => {
      const ceilingRuntime = await loadInstallationFile(
        t,
        {
          ...installation,
          repositoryNetworkPolicyCeiling: [...repositoryNetworkPolicyCeiling],
          backend: [...installation.backend, backend],
          repository: { id: backend.drivers.repo, configuration: { sessionDurationSeconds: 600 } },
        },
        {
          createOpenShellBackend: (definition) =>
            createOpenShellBackend(definition, { gatewayClient }),
        },
      );
      assert.ok(ceilingRuntime?.repositoryRegistry && ceilingRuntime.repositoryAdmission);
      Reflect.set(
        ceilingRuntime.computeDriver,
        "apiClients",
        Promise.resolve({
          core,
          apps: {
            async listNamespacedDeployment() {
              return { items: [] };
            },
          },
        }),
      );
      const ceilingDelivery = credentialSourceDeliveryBinding(ceilingRuntime);
      assert.ok(ceilingDelivery);
      const ceilingController = OpenClawController.forInstallation(
        controller.installation,
        {
          state,
          ...installationControllerOptions(
            ceilingRuntime.installation,
            ceilingRuntime.repositoryRegistry,
          ),
          credentialSourceDelivery: ceilingDelivery,
          namespaceLifecycleBindings: ceilingRuntime.namespaceLifecycleBindings,
          backends: ceilingRuntime.installation.backend,
        },
        ceilingRuntime.repositoryAdmission,
      );
      for (const capability of ["iam", "configuration", "secret"] as const) {
        const selected = controller.selectedDriver(capability);
        ceilingController.registerDriver(selected);
        ceilingController.selectDriver(capability, selected.id);
      }
      ceilingController.registerDriver(ceilingRuntime.computeDriver);
      ceilingController.selectDriver("compute", ceilingRuntime.computeDriver.id);
      installSelectedSandboxDrivers(ceilingController, ceilingRuntime);
      const ceilingOwner = await installTokenServiceDriver(
        ceilingController,
        { ...ceilingRuntime, secretDriver: driver },
        state,
        { githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock } },
      );
      assert.ok(ceilingOwner);
      const ceilingApp = createApp(ceilingController);
      return {
        owner: ceilingOwner,
        request: (
          method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
          url: string,
          body?: unknown,
        ) => inject(method, url, body, ceilingApp),
      };
    };

    // Enroll a shared ready Source covering both org-b/app and org-b/other under a wider ceiling.
    const broader = await composeForCeiling([
      { repository: "org-b/app", access: "read" },
      { repository: "org-b/other", access: "read" },
    ]);
    const sharedCreated = await broader.request("POST", `${base}/credential-sources`, {
      name: "Shared org-b app and other",
      type: "github-app-installation",
      clientId,
      repositoryRefs: ["app", "other"],
    });
    assert.equal(sharedCreated.statusCode, 201, sharedCreated.body);
    const sharedSourceId: string = sharedCreated.json().data.id;
    const sharedSourceInstance = {
      sourceRef: {
        kind: "credential_source" as const,
        namespaceId,
        id: sharedSourceId,
      },
      tokenServiceInstanceId: instanceId,
    };
    assert.ok((await broader.owner.resolveCredential(sharedSourceInstance, t.signal)).credential);

    // Tightening the Installation ceiling to remove org-b/other invalidates the shared Source for
    // resolution and renewal, AND forces deployment of an Agent requesting only "app" to skip the
    // over-broad shared Source and enroll a clean single-repository Source instead.
    const tightened = await composeForCeiling([{ repository: "org-b/app", access: "read" }]);
    const mintsBeforeTightenedCheck = github.issuesOfTokens.length;
    await assert.rejects(
      () => tightened.owner.resolveCredential(sharedSourceInstance, t.signal),
      /scope is no longer approved/,
    );
    await assert.rejects(
      () => tightened.owner.forceRefresh(sharedSourceInstance, t.signal),
      /scope is no longer approved/,
    );
    assert.ok(tightened.owner instanceof OCCTokenServiceDriver);
    const maintenance = await tightened.owner.maintainGitSources(10);
    assert.equal(maintenance.failed, true);
    assert.equal(github.issuesOfTokens.length, mintsBeforeTightenedCheck);

    // Also verify the earlier org-a/app ceiling rejects the org-b shared Source without minting.
    await assert.rejects(
      () => owner.resolveCredential(sharedSourceInstance, t.signal),
      /scope is no longer approved/,
    );
    assert.equal(github.issuesOfTokens.length, mintsBeforeTightenedCheck);

    // Deploy the Agent requesting only "app" under the tightened org-b/app ceiling: must skip
    // sharedSourceId (whose full scope includes org-b/other) and enroll a clean org-b/app Source.
    expectedRepositoryIds.splice(1);
    const tightenedDeploy = await tightened.request("POST", `${base}/agents/${agentId}/deploy`, {});
    assert.equal(tightenedDeploy.statusCode, 202, tightenedDeploy.body);
    assert.equal(github.issuesOfTokens.length, mintsBeforeTightenedCheck + 1);
    const revisions = await state.read((view) =>
      view.revisions.listRevisions(namespaceId, agentId),
    );
    assert.equal(revisions.length, 1);
    const deployedRepoBinding = revisions[0]!.credentialDeployment?.bindings.find(
      ({ consumer }) => consumer.kind === "repository",
    );
    assert.ok(deployedRepoBinding);
    const cleanSourceId = deployedRepoBinding.sourceRef.id;
    assert.notEqual(cleanSourceId, sharedSourceId);
    assert.deepEqual(revisions[0]!.sandboxPolicy?.repositoryNetworkPolicy?.grants, [
      { repository: "org-b/app", access: "read" },
    ]);
    const cleanSource = await state.read((view) =>
      view.credentialSources.findCredentialSource(namespaceId, cleanSourceId),
    );
    assert.ok(
      cleanSource?.ownerCapability === "token_service" &&
        cleanSource.type === "github-app-installation",
    );
    assert.deepEqual(
      cleanSource.scope.repositories.map(({ repository }) => repository),
      ["org-b/app"],
    );
    await tightened.owner.assertCurrentGitHubAppSourceScope(cleanSource);
    assert.ok(
      (
        await tightened.owner.resolveCredential(
          {
            sourceRef: { kind: "credential_source", namespaceId, id: cleanSourceId },
            tokenServiceInstanceId: instanceId,
          },
          t.signal,
        )
      ).credential,
    );

    // A second Agent requesting "app" reuses the clean Source while still skipping sharedSourceId.
    const secondAgent = await tightened.request("POST", `${base}/agents`, {
      name: `Clean reuse ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
      repositoryAccess: {
        githubAppClientId: clientId,
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: "app", access: "read" }],
      },
    });
    assert.equal(secondAgent.statusCode, 201, secondAgent.body);
    const secondAgentId: string = secondAgent.json().data.id;
    const secondPath = `${base}/agents/${secondAgentId}`;
    const networking = `${secondPath}/sandbox-policy/networking`;
    const enable = await tightened.request("PATCH", `${networking}/editing`, { enabled: true });
    assert.equal(enable.statusCode, 200, enable.body);
    const current = await tightened.request("GET", networking);
    assert.equal(current.statusCode, 200, current.body);
    const saved = await tightened.request("PUT", networking, {
      expectedVersion: current.json().data.policy.version,
      additions: [{ id: "github", ...curl }],
    });
    assert.equal(saved.statusCode, 200, saved.body);
    const bindDirect = async (path: string) => {
      const template = await tightened.request("POST", "/connection-templates", {
        namespaceId,
        displayName: `Direct GET ${path}`,
        mode: "static",
        destinations: [{ host: "api.github.com", port: 443, path, method: "GET" }],
      });
      assert.equal(template.statusCode, 201, template.body);
      const source = await tightened.request("POST", `${base}/credential-sources`, {
        name: `Direct GET ${path}`,
        type: "static",
        connectionTemplateId: template.json().data.id,
        secret: randomUUID(),
      });
      assert.equal(source.statusCode, 201, source.body);
      const patched = await tightened.request("PATCH", secondPath, {
        configurationId: config.json().data.id,
        credentialSources: [
          { sourceId: modelSource.id },
          { sourceId: source.json().data.id, environment: "DIRECT_API_TOKEN" },
        ],
      });
      assert.equal(patched.statusCode, 200, patched.body);
    };

    // Repository metadata must stay public when a direct request names the same destination.
    await bindDirect("/repos/org-b/app");
    const collision = await tightened.request("POST", `${secondPath}/deploy`, {});
    assert.equal(collision.statusCode, 409, collision.body);
    assert.equal(collision.json().error.code, "RESOURCE_CONFLICT");
    assert.match(collision.json().error.message, /public repository request/u);
    const written = await pool.query(
      `SELECT
         (SELECT count(*)::int FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2) AS revisions,
         (SELECT count(*)::int FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND revision_id IS NOT NULL) AS work`,
      [namespaceId, secondAgentId],
    );
    assert.deepEqual(written.rows, [{ revisions: 0, work: 0 }]);

    await bindDirect("/user");
    const mintsBeforeSecondDeploy = github.issuesOfTokens.length;
    const secondDeploy = await tightened.request("POST", `${secondPath}/deploy`, {});
    assert.equal(secondDeploy.statusCode, 202, secondDeploy.body);
    assert.equal(github.issuesOfTokens.length, mintsBeforeSecondDeploy);
    const secondRevisions = await state.read((view) =>
      view.revisions.listRevisions(namespaceId, secondAgentId),
    );
    assert.equal(secondRevisions.length, 1);
    const admitted = secondRevisions[0]!.credentialDeployment;
    assert.ok(admitted);
    const curlGet = (path: string) => ({
      ...curl,
      requestPolicy: { type: "http", method: "GET", path },
    });
    // The public metadata request keeps curl; every process may use the direct route.
    const directGet = { ...curlGet("/user"), binary: ANY_EXECUTABLE };
    assert.deepEqual(
      admitted.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
      [curlGet("/repos/org-b/app"), directGet],
    );
    const direct = admitted.bindings.find(({ consumer }) => consumer.kind === "credential_source");
    assert.deepEqual(
      admitted.injectionPolicies.find(({ bindingRef }) => bindingRef === direct?.bindingRef)
        ?.allowedRequests,
      [{ ...directGet, presentation: { header: "authorization" } }],
    );
    assert.equal(
      secondRevisions[0]!.credentialDeployment?.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      )?.sourceRef.id,
      cleanSourceId,
    );
  },
);

// When sharing a fixture database, seed the identity a restarted API would read from Kubernetes.
async function seedTokenServiceStoreIdentity(
  pool: pg.Pool,
  store: PrivateSecretStore,
  installationId: string,
  driverId: string,
) {
  const result = await pool.query<{ store_identity: string }>(
    "SELECT store_identity FROM occ.token_service_instances WHERE driver_id=$1",
    ["occ"],
  );
  const identity = result.rows[0]?.store_identity;
  if (identity !== undefined) {
    const id = `token-service-store-identity:${driverId}`;
    await store.create({ installationId, id }, identity);
  }
}

function withInstallationSecret(
  runtime: NonNullable<Awaited<ReturnType<typeof loadInstallationFile>>>,
  driver: ReturnType<typeof useInstallationSecretDriver>["driver"],
) {
  return {
    ...runtime,
    installation: {
      ...runtime.installation,
      drivers: {
        ...runtime.installation.drivers,
        secret: { ...runtime.installation.drivers.secret, id: driver.id },
      },
    },
    secretDriver: driver,
  };
}

const boxGitOptions = {
  skip: databaseUrl ? false : "Set OCC_TEST_DATABASE_URL to a migrated PostgreSQL fixture.",
};

const boxGitCases = [
  [
    "Strands Box refuses activation when Stop commits after material preparation",
    { kind: "recheck", during: "activation", change: "stop" },
  ],
  [
    "Strands Box refuses activation when a new deploy supersedes the prepared revision",
    { kind: "recheck", during: "activation", change: "supersede" },
  ],
  [
    "Strands Box refuses material when repository access narrows during a custody read",
    { kind: "recheck", during: "custody", change: "downgrade-repo" },
  ],
  [
    "Strands Box refuses the material POST when model authority is lost during SDK authentication",
    { kind: "recheck", during: "sdk-auth", change: "revoke-actor-model" },
  ],
  [
    "Strands Box refuses the release POST when model authority is lost during SDK authentication",
    { kind: "recheck", during: "release-auth", change: "revoke-actor-model" },
  ],
  [
    "Strands Box refuses the material POST when its prepare transaction rolls back",
    { kind: "recheck", during: "sdk-auth", change: "rollback", stage: "prepare" },
  ],
  [
    "Strands Box refuses the release POST when its prepare transaction rolls back",
    { kind: "recheck", during: "release-auth", change: "rollback", stage: "prepare" },
  ],
  [
    "Strands Box refuses the material POST when its Compute preparation dispatch rolls back",
    { kind: "recheck", during: "sdk-auth", change: "rollback", stage: "compute" },
  ],
  [
    "Strands Box refuses the material POST when its enclosing Worker handoff rolls back",
    { kind: "recheck", during: "sdk-auth", change: "rollback", stage: "handoff" },
  ],
  [
    "Strands Box refuses the release POST when its enclosing Worker handoff rolls back",
    { kind: "recheck", during: "release-auth", change: "rollback", stage: "handoff" },
  ],
  [
    "Strands Box sends one authenticated release POST when model authority is retained",
    { kind: "recheck", during: "release-auth", change: "retain-actor-model" },
  ],
  [
    "Strands Box refuses activation when model authority is lost after the authenticated material POST",
    { kind: "recheck", during: "stored", change: "revoke-actor-model" },
  ],
  [
    "Strands Box recovers stored material after losing the SDK reply",
    { kind: "recheck", during: "sdk-auth", change: "retain-actor-model" },
  ],
  [
    "Strands Box refuses material delivery when repository access is downgraded after admission",
    { kind: "recheck", during: "queued", change: "downgrade-repo" },
  ],
  [
    "Strands Box refuses material delivery when repository access narrows before resolution",
    { kind: "recheck", during: "material", change: "downgrade-repo" },
  ],
  [
    "Strands Box refuses activation when model Source is withdrawn after preparation",
    { kind: "recheck", during: "activation", change: "withdraw-model" },
  ],
  [
    "Strands Box refuses activation when direct Source withdrawal is pending after preparation",
    { kind: "recheck", during: "activation", change: "withdraw-direct" },
  ],
  [
    "Strands Box refuses material delivery and audits authorization_denial when deployer loses model Source IAM",
    { kind: "recheck", during: "material", change: "revoke-actor-model" },
  ],
  [
    "Strands Box refuses activation and audits authorization_denial when Agent loses repository Source IAM",
    { kind: "recheck", during: "activation", change: "revoke-agent-repo" },
  ],
  [
    "Box omits issue creation without the API host",
    { kind: "discovery", when: "serving", reduction: "pull_request", omit: "api.github.com" },
  ],
  [
    "Strands Box discovers GitHub after startup and withdraws serving access when PR permission narrows",
    { kind: "discovery", when: "serving", reduction: "pull_request" },
  ],
  [
    "A local Read grant preserves another Client's Box writer until an Installation cap withdraws it",
    { kind: "discovery", when: "serving", reduction: "installation" },
  ],
  [
    "Restoring a GitHub grant cannot activate an already withdrawn queued Box deployment",
    { kind: "discovery", when: "queued" },
  ],
  [
    "The Worker checks GitHub again before releasing an admitted Box revision",
    { kind: "discovery", when: "activation" },
  ],
  [
    "A GitHub withdrawal committed during Box publication wins on a Repeatable Read pool",
    { kind: "discovery", when: "publication" },
  ],
  [
    "A GitHub withdrawal committed after Box publication prevents activation dispatch",
    { kind: "discovery", when: "dispatch" },
  ],
  [
    "Active staged revision rethrows bindAgent IAM denial and persists authorization_denial",
    { kind: "discovery", when: "bind-agent" },
  ],
  [
    "Strands Box whole-Agent deployment releases Git without a GitHub API endpoint",
    {
      kind: "rotation",
      during: "maintenance",
      reason: "REVISION_INCOMPLETE",
      omit: "api.github.com",
    },
  ],
  [
    "Strands Box whole-Agent deployment refuses Git without its HTTPS endpoint",
    { kind: "missing-git", omit: "github.com" },
  ],
  [
    "Strands Box whole-Agent deployment admits GitHub Git + PR publication and offline renewal authorization",
    { kind: "renewal" },
  ],
  [
    "Strands Box whole-Agent deployment releases just before Git expiry and recovers the same release",
    { kind: "expiry", firstRelease: "before", expectedCreates: 1 },
  ],
  [
    "Strands Box whole-Agent deployment refuses first release at effective Git expiry",
    { kind: "expiry", firstRelease: "at", expectedCreates: 0 },
  ],
  [
    "Strands Box keeps a released revision active when Git rotation overlaps maintenance",
    { kind: "rotation", during: "maintenance", reason: "REVISION_INCOMPLETE" },
  ],
  [
    "Strands Box keeps a released revision active when Git rotation starts after maintenance preparation",
    { kind: "rotation", during: "activation", reason: "REVISION_FINALIZATION_INCOMPLETE" },
  ],
] as const;

for (const [name, scenario] of boxGitCases) {
  test(name, boxGitOptions, boxGitCase(scenario));
}

function boxGitCase(scenario: (typeof boxGitCases)[number][1]) {
  return async (t: TestContext) => {
    const { controller, createApp, inject, principal, state, pool, adminAccount } =
      await createPostgresAgentApp(t, {
        label: "strands-box-github-pr-and-apis",
        authSecret: "strands-box-github-pr-and-apis-secret",
        requestAudit: true,
        controllerOptions: {
          ...installationControllerOptions(undefined),
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
        },
        appOptions: {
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
    const createdNamespace = await inject("POST", "/namespaces", {
      name: `Strands Box PR ${randomUUID()}`,
    });
    assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
    const namespaceId: string = createdNamespace.json().data.id;
    let stopLiveWorker: (() => Promise<void>) | undefined;
    t.after(async () => {
      try {
        await stopLiveWorker?.();
      } finally {
        await settleNamespaceWork([namespaceId]);
      }
    });
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    const { core, driver } = useInstallationSecretDriver(controller);
    const store = driver.privateSecrets;
    assert.ok(store);

    const permissions = {
      metadata: "read",
      contents: "write",
      issues: "read",
      pull_requests: "write",
    };
    const registryPath = join(
      await temporaryDirectory(t, "occ-box-git-registry-"),
      "registry.json",
    );
    const backend = {
      id: "box-github-backend",
      type: "github" as const,
      configuration: scenario.kind === "discovery" ? {} : { registryPath },
      drivers: { repo: "box-github-repo-policy" },
    };
    const writeRegistry = (allowed: Record<string, string>) =>
      writeFile(
        registryPath,
        JSON.stringify({
          version: 1,
          backendId: backend.id,
          providerInstanceId: "box-github-provider",
          appId: fixtureAppId,
          githubInstallationId: fixtureInstallationId,
          maximumDurationSeconds: 600,
          repositories: [
            {
              repository: fixtureRepository.split("/")[1]!.toUpperCase(),
              repositoryRef: "app",
              namespaces: [
                {
                  namespaceId,
                  profiles: ["github-repository"],
                  nativeGit: "v1",
                  permissions: allowed,
                },
              ],
            },
          ],
        }),
        { mode: 0o644 },
      );
    if (scenario.kind !== "discovery") {
      await writeRegistry(permissions);
    }

    const clock = createControlledClock();
    const tls = await createTlsMaterial(t);
    let beforeIssue: (() => Promise<void>) | undefined;
    let tokenLifetimeMs = 3_600_000;
    let repeatedToken: string | undefined;
    let wrongRepository = false;
    let onRevokeRequest: (() => Promise<void>) | undefined;
    let abortAfterResponse: AbortController | undefined;
    let responseReady = false;
    // Only the issuer observes this clock. Its first read after the provider
    // produces a mint packet is after consuming and parsing the entire body.
    const issuerClock = {
      wallNow() {
        if (responseReady && abortAfterResponse) {
          responseReady = false;
          abortAfterResponse.abort(new DOMException("Maintenance deadline", "TimeoutError"));
        }
        return clock.wallNow();
      },
    };
    const github = createGitHubProtocol({
      beforeIssue: async () => {
        await beforeIssue?.();
      },
      clock,
      tokenLifetimeMs: () => tokenLifetimeMs,
      tokenResponse: (packet) => {
        responseReady = abortAfterResponse !== undefined;
        return {
          ...packet,
          token: repeatedToken ?? packet.token,
          repositories: wrongRepository
            ? packet.repositories.map((repo) => ({ ...repo, full_name: "fixture/renamed" }))
            : packet.repositories,
        };
      },
      expectedRepositoryIds: [fixtureRepositoryId],
      additionalPermissions: [
        { metadata: "read", contents: "write", pull_requests: "write" },
        { metadata: "read", contents: "write", pull_requests: "write", issues: "write" },
        { metadata: "read", contents: "read" },
        { metadata: "read", contents: "write" },
      ],
    });
    const apiOrigin = await listen(
      t,
      createServer(tls, async (request, response) => {
        if (request.method === "DELETE" && request.url === "/installation/token") {
          await onRevokeRequest?.();
        }
        return github.handleRequest(request, response);
      }),
    );
    const k8sNamespace = kubernetesNamespaceName(namespaceId);
    const workspace = core.addNamespace(namespaceId);
    const namespaceObject = core.namespaces.get(workspace);
    assert.ok(namespaceObject);
    Object.assign(namespaceObject, { apiVersion: "v1", kind: "Namespace" });

    await seedTokenServiceStoreIdentity(pool, store, controller.installation.id, driver.id);

    const baseInstallation = buildSandboxInstallation();
    const computeConfig = baseInstallation.drivers.compute.configuration;
    computeConfig.images = {
      ...computeConfig.images,
      gateway: fixtureRelease.gateway,
      agent: fixtureRelease.agent,
    };
    Reflect.deleteProperty(computeConfig.network, "gatewayClients");
    Object.assign(computeConfig.network, {
      pluginStatusProxySourceCidrs: ["127.0.0.1/32"],
      providerHarness: { mode: "namespace", port: 18790 },
    });
    Object.assign(computeConfig, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    const omit = "omit" in scenario ? scenario.omit : undefined;
    const boxOptions = boxSelection(k8sNamespace, "amd64");
    const makeBoxRuntime = async (
      agentGrant: {
        profile: "openai-responses";
        agentId: string;
        sourceId: string;
        allowRepositoryAccess?: boolean;
      },
      access: "read" | "write" = "write",
    ) => {
      const installation = {
        ...baseInstallation,
        backend: [backend],
        repository: { id: backend.drivers.repo, configuration: { sessionDurationSeconds: 600 } },
        sandboxNetworkPolicyCeiling: [],
        ...(scenario.kind !== "discovery" && {
          repositoryNetworkPolicyCeiling: [{ repository: fixtureRepository, access }],
        }),
        runtime: { nativeWorkerSupport: "custom-image" as const },
        drivers: {
          ...baseInstallation.drivers,
          compute: {
            ...baseInstallation.drivers.compute,
            id: controller.selectedDriver("compute").id,
          },
          token_service: { id: "occ", configuration: {} },
          sandbox: {
            id: "strands-box-sandbox",
            configuration: {
              ...boxOptions,
              kubernetes: {
                ...boxOptions.kubernetes,
                stockLauncher: {
                  namespace: k8sNamespace,
                  agentGrants: [agentGrant],
                },
              },
              policy: {
                ...boxOptions.policy,
                network: {
                  endpoints: [
                    { host: "api.openai.com", ports: [443] },
                    { host: "github.com", ports: [443] },
                    { host: "api.github.com", ports: [443] },
                  ].filter(({ host }) => host !== omit),
                },
              },
            },
          },
        },
      };
      const runtime = await loadInstallationFile(t, installation);
      assert.ok(runtime?.repositoryAdmission);
      assert.ok(
        Reflect.set(
          runtime.computeDriver,
          "apiClients",
          Promise.resolve({
            core,
            apps: {
              async listNamespacedDeployment() {
                return { items: [] };
              },
            },
            version: {
              async getCode() {
                return { gitVersion: "v1.35.0" };
              },
            },
          }),
        ),
      );
      const delivery = credentialSourceDeliveryBinding(runtime);
      assert.ok(delivery);
      const boxed = OpenClawController.forInstallation(
        controller.installation,
        {
          state,
          ...installationControllerOptions(runtime.installation, runtime.repositoryRegistry),
          credentialSourceDelivery: delivery,
          namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
          backends: runtime.installation.backend,
        },
        runtime.repositoryAdmission,
      );
      for (const capability of ["iam", "configuration", "secret"] as const) {
        const selected = controller.selectedDriver(capability);
        boxed.registerDriver(selected);
        boxed.selectDriver(capability, selected.id);
      }
      boxed.registerDriver(runtime.computeDriver);
      boxed.selectDriver("compute", runtime.computeDriver.id);
      installSelectedSandboxDrivers(boxed, runtime);
      boxed.installPluginDrivers([new OCCPluginDriver()]);
      const owner = await installTokenServiceDriver(
        boxed,
        { ...runtime, secretDriver: driver },
        state,
        { githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock: issuerClock } },
      );
      assert.ok(owner);
      const app = createApp(boxed);
      return {
        runtime,
        boxConfig: installation.drivers.sandbox.configuration,
        boxed,
        app,
        owner,
        request: (
          method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
          url: string,
          body?: unknown,
        ) => inject(method, url, body, app),
      };
    };

    // Bootstrap with a placeholder grant first so we can enroll Sources & save the Agent.
    const bootstrap = await makeBoxRuntime({
      profile: "openai-responses",
      agentId: randomUUID(),
      sourceId: randomUUID(),
      allowRepositoryAccess: true,
    });
    const appKey = github.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const register = async (runtime: typeof bootstrap, reviewed?: object) => {
      const client = await runtime.request("POST", "/credential-clients", {
        kind: "github-app",
        displayName: "Strands Box GitHub App",
        appId: fixtureAppId,
        privateKey: appKey,
        ...reviewed,
      });
      assert.equal(client.statusCode, 201, client.body);
      return client.json().data.id as string;
    };
    const clientId = scenario.kind === "discovery" ? undefined : await register(bootstrap);

    const modelSourceRes = await bootstrap.request("POST", `${base}/credential-sources`, {
      name: "Box OpenAI Model",
      type: "static",
      config: { provider_preset: "openai" },
      secret: `sk-box-openai-${randomUUID()}`,
    });
    assert.equal(modelSourceRes.statusCode, 201, modelSourceRes.body);
    const modelSourceId: string = modelSourceRes.json().data.id;

    let directSourceId: string | undefined;
    if (scenario.kind === "recheck" && scenario.change === "withdraw-direct") {
      const directTemplate = await bootstrap.request("POST", "/connection-templates", {
        namespaceId,
        displayName: "GitHub User Direct API",
        mode: "static",
        destinations: [{ host: "api.github.com", port: 443, path: "/user", method: "GET" }],
      });
      assert.equal(directTemplate.statusCode, 201, directTemplate.body);
      const directSource = await bootstrap.request("POST", `${base}/credential-sources`, {
        name: "GitHub User Direct Source",
        type: "static",
        connectionTemplateId: directTemplate.json().data.id,
        secret: `ghp-user-direct-${randomUUID()}`,
      });
      assert.equal(directSource.statusCode, 201, directSource.body);
      directSourceId = directSource.json().data.id;
    }

    const configRes = await bootstrap.request("POST", `${base}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-4.1"),
    });
    assert.equal(configRes.statusCode, 201, configRes.body);

    const repositoryAccess = (access: "read" | "write") => ({
      githubAppClientId: clientId,
      defaultProfile: "github-repository",
      repositories: [{ repositoryRef: "app", access }],
    });
    const agentRes = await bootstrap.request("POST", `${base}/agents`, {
      name: `Strands Box PR Agent ${randomUUID()}`,
      configurationId: configRes.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSourceId },
      credentialSources: [
        { sourceId: modelSourceId },
        ...(directSourceId ? [{ sourceId: directSourceId, environment: "DIRECT_USER_TOKEN" }] : []),
      ],
      ...(clientId && { repositoryAccess: repositoryAccess("write") }),
    });
    assert.equal(agentRes.statusCode, 201, agentRes.body);
    const agentId: string = agentRes.json().data.id;

    // Now compose with the real Agent + model Source grant enabling repository access.
    const agentGrant = {
      profile: "openai-responses",
      agentId,
      sourceId: modelSourceId,
      allowRepositoryAccess: true,
    } as const;
    const active = await makeBoxRuntime(agentGrant);
    // The Kubernetes fixture needs the real admitted revision ID. Hold the already
    // started Worker's idle health callback until that fixture can accept requests.
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const race =
      scenario.kind === "discovery" &&
      (scenario.when === "publication" || scenario.when === "dispatch");
    const workerName = `github-publication-${randomUUID()}`;
    const makeWorker = (emit: (event: Readonly<Record<string, unknown>>) => void = () => {}) =>
      createControllerWorker({
        pool: new pg.Pool({
          connectionString: databaseUrl,
          ...(race && {
            application_name: workerName,
            options: "-c default_transaction_isolation=repeatable\\ read",
          }),
        }),
        drivers: withInstallationSecret(active.runtime, driver),
        githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
        ...(scenario.kind === "discovery" && {
          onHealthy: async () => {
            ready.resolve();
            await resume.promise;
          },
        }),
        pollIntervalMs: 15,
        maxAttempts: 5,
        emit,
      });
    const liveWorker = scenario.kind === "discovery" ? makeWorker() : undefined;
    const agentPath = `${base}/agents/${agentId}`;
    const policyPath = (client: string) =>
      `/credential-clients/${client}/github-app/installations/${fixtureInstallationId}/repositories`;
    const identity = { repositoryId: fixtureRepositoryId, repository: fixtureRepository };
    const updatePolicy = async (client: string, edit: object) => {
      const path = policyPath(client);
      const current = await active.request("GET", path);
      assert.equal(current.statusCode, 200, current.body);
      const { version, repositories } = current.json().data;
      assert.deepEqual(repositories, [identity]);
      const save = await active.request("PUT", path, { version, ...edit });
      assert.equal(save.statusCode, 200, save.body);
    };
    const changeAccess = (client: string, level: "read" | "write" | "publish") =>
      updatePolicy(client, {
        changes: [
          {
            ...identity,
            namespaces: [
              {
                namespaceId,
                access: level === "read" ? "read" : "write",
                ...(level === "publish" && { apiLimits: { pull_requests: "write" } }),
              },
            ],
          },
        ],
      });
    let liveClient: string | undefined;
    if (scenario.kind === "discovery") {
      assert.ok(liveWorker);
      stopLiveWorker = async () => {
        resume.resolve();
        await liveWorker.stop();
      };
      await liveWorker.start();
      await within(ready.promise, "the running Worker to report healthy");
      const preview = await active.request("POST", "/credential-clients/github-app/preview", {
        appId: fixtureAppId,
        privateKey: appKey,
      });
      assert.equal(preview.statusCode, 200, preview.body);
      liveClient = await register(active, {
        registrationId: randomUUID(),
        installations: preview.json().data.installations,
      });
      await changeAccess(liveClient, "publish");
      const pair = { githubAppClientId: liveClient, githubInstallationId: fixtureInstallationId };
      const assigned = { defaultProfile: "github-repository", ...pair, repositories: [] };
      const body = (repositoryAccess: object) => ({
        configurationId: configRes.json().data.id,
        repositoryAccess,
      });
      if (scenario.when === "queued") {
        // Sign out this administrator while GitHub is preparing the discovery
        // token. The pending save must not assign the account to future editors.
        const admin = await signInToControllerApp(active.app, adminAccount);
        const headers = { host: new URL(admin.origin).host, ...authenticatedHeaders(admin) };
        beforeIssue = async () => {
          const logout = await active.app.inject({
            method: "POST",
            url: "/api/auth/sign-out",
            headers,
            payload: {},
          });
          assert.equal(logout.statusCode, 200, logout.body);
        };
        const refused = await active.app.inject({
          method: "PATCH",
          url: agentPath,
          headers,
          payload: body(assigned),
        });
        beforeIssue = undefined;
        assert.equal(refused.statusCode, 403, refused.body);
        const unchanged = await active.request("GET", agentPath);
        assert.equal(unchanged.statusCode, 200, unchanged.body);
        assert.equal(unchanged.json().data.repositoryAccess, undefined);
      }
      const assignedResponse = await active.request("PATCH", agentPath, body(assigned));
      assert.equal(assignedResponse.statusCode, 200, assignedResponse.body);
      // A separate Namespace editor can select an approved repository but cannot
      // change the account or use a guessed installation to trigger another reveal.
      const credentials = { email: `editor-${randomUUID()}@example.test`, password: randomUUID() };
      const editor = await inject("POST", "/api/auth/accounts", {
        ...credentials,
        name: "Repository editor",
      });
      assert.equal(editor.statusCode, 201, editor.body);
      for (const [resourceKind, resourceId, actions] of [
        ["agent", agentId, ["read", "update"]],
        ["configuration", configRes.json().data.id, ["read"]],
        ["credential_source", modelSourceId, ["operate"]],
        ["namespace", namespaceId, ["read"]],
      ] as const) {
        const role = await active.request("POST", `${base}/iam/roles`, {
          name: `Editor ${resourceKind}`,
          permissions: actions.map((action) => ({ action, resourceKind })),
        });
        assert.equal(role.statusCode, 201, role.body);
        const binding = await active.request("POST", `${base}/iam/access-bindings`, {
          subjectKind: "identity",
          subjectId: editor.json().data.principalId,
          roleId: role.json().data.id,
          resourceKind,
          resourceId,
        });
        assert.equal(binding.statusCode, 201, binding.body);
      }
      const session = await signInToControllerApp(active.app, credentials);
      const edit = (method: "GET" | "PATCH", url: string, payload?: object) =>
        active.app.inject({
          method,
          url,
          headers: { host: new URL(session.origin).host, ...authenticatedHeaders(session) },
          ...(payload && { payload }),
        });
      const optionsPath = `${agentPath}/repository-options`;
      const before = github.issuesOfTokens.length;
      const switched = await edit(
        "PATCH",
        agentPath,
        body({ ...assigned, githubInstallationId: "999" }),
      );
      assert.equal(switched.statusCode, 403, switched.body);
      const cleared = await edit(
        "PATCH",
        agentPath,
        body({ defaultProfile: assigned.defaultProfile, repositories: [] }),
      );
      assert.equal(cleared.statusCode, 403, cleared.body);
      assert.equal(github.issuesOfTokens.length, before);
      const offered = await edit("GET", `${optionsPath}?${new URLSearchParams(pair)}`);
      assert.equal(offered.statusCode, 200, offered.body);
      const [option] = offered.json().data;
      assert.equal(option.repositoryRef, fixtureRepositoryId);
      assert.equal(option.displayName, fixtureRepository);
      assert.equal(option.githubSelection.repository, fixtureRepository);
      assert.equal(option.githubSelection.access, "write");
      assert.deepEqual(option.githubSelection.apiLimits, { pull_requests: "write" });
      assert.equal(option.githubAccess, undefined);
      const selected = {
        ...assigned,
        repositories: [
          {
            repositoryRef: option.repositoryRef,
            repository: option.githubSelection.repository,
            review: option.githubSelection.review,
            access: "write",
          },
        ],
      };
      const saved = await edit("PATCH", agentPath, body(selected));
      assert.equal(saved.statusCode, 200, saved.body);
      assert.deepEqual(saved.json().data.repositoryAccess, selected);
      // Dropping access under the assigned account works without a GitHub read.
      const afterSave = github.issuesOfTokens.length;
      const removed = await edit("PATCH", agentPath, body(assigned));
      assert.equal(removed.statusCode, 200, removed.body);
      assert.deepEqual(removed.json().data.repositoryAccess, assigned);
      assert.equal(github.issuesOfTokens.length, afterSave);
      const restored = await edit("PATCH", agentPath, body(selected));
      assert.equal(restored.statusCode, 200, restored.body);
    }
    // The first deployment needs Agent operate to provision runtime credentials.
    // Losing it later must not prevent withdrawal of claimed or newly published work.
    const deployer =
      scenario.kind === "discovery" &&
      (scenario.when === "publication" || scenario.when === "dispatch")
        ? await deployWithTemporaryOperate({ app: active.app, pool, inject, namespaceId }, agentId)
        : undefined;
    let delegateDeployer = principal.id;
    const deploy = async () => {
      if (
        scenario.kind !== "recheck" ||
        (scenario.change !== "revoke-actor-model" &&
          scenario.change !== "retain-actor-model" &&
          scenario.change !== "rollback")
      ) {
        return active.request("POST", `${agentPath}/deploy`, {});
      }
      const { id, headers } = await namespaceMember(
        { app: active.app, pool, inject, namespaceId },
        "Staged deployment delegate",
        [
          { action: "create", resourceKind: "credential_source" },
          { action: "deploy", resourceKind: "agent" },
          { action: "read", resourceKind: "agent" },
          { action: "operate", resourceKind: "agent" },
          { action: "update", resourceKind: "agent" },
          { action: "manage_policy", resourceKind: "agent" },
          { action: "read", resourceKind: "namespace" },
          { action: "read", resourceKind: "sandbox_policy" },
          { action: "update", resourceKind: "sandbox_policy" },
          { action: "read", resourceKind: "configuration" },
        ],
      );
      delegateDeployer = id;
      const role = await active.request("POST", `${base}/iam/roles`, {
        name: "Use source for staged deployment",
        permissions: [{ action: "operate", resourceKind: "credential_source" }],
      });
      assert.equal(role.statusCode, 201, role.body);
      const admitted = await active.request("POST", `${agentPath}/deploy`, {});
      assert.equal(admitted.statusCode, 202, admitted.body);
      const first = await state.read(({ revisions }) =>
        revisions.findRevision(namespaceId, agentId, admitted.json().data.id),
      );
      const git = first?.credentialDeployment?.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      );
      assert.ok(git);
      for (const resourceId of [modelSourceId, git.sourceRef.id]) {
        const grant = await active.request("POST", `${base}/iam/access-bindings`, {
          subjectKind: "identity",
          subjectId: delegateDeployer,
          roleId: role.json().data.id,
          resourceKind: "credential_source",
          resourceId,
        });
        assert.equal(grant.statusCode, 201, grant.body);
      }
      return active.app.inject({
        method: "POST",
        url: `${agentPath}/deploy`,
        headers,
        payload: {},
      });
    };
    let bindDeployer:
      | {
          id: string;
          deployed: Awaited<ReturnType<typeof active.request>>;
          revoke: () => Promise<void>;
        }
      | undefined;
    if (scenario.kind === "discovery" && scenario.when === "bind-agent") {
      const { id, headers } = await namespaceMember(
        { app: active.app, pool, inject, namespaceId },
        "Live bindAgent deployer",
        [
          ...liveDeploymentPermissions.filter(
            ({ action, resourceKind }) => !(action === "deploy" && resourceKind === "agent"),
          ),
          { action: "operate", resourceKind: "agent" },
        ],
      );
      const deployRole = await active.request("POST", `${base}/iam/roles`, {
        name: "Temporary Agent deployer",
        permissions: [{ action: "deploy", resourceKind: "agent" }],
      });
      assert.equal(deployRole.statusCode, 201, deployRole.body);
      const deployGrant = await active.request("POST", `${base}/iam/access-bindings`, {
        subjectKind: "identity",
        subjectId: id,
        roleId: deployRole.json().data.id,
        resourceKind: "agent",
        resourceId: agentId,
      });
      assert.equal(deployGrant.statusCode, 201, deployGrant.body);
      const admitted = await active.app.inject({
        method: "POST",
        url: `${agentPath}/deploy`,
        headers,
        payload: {},
      });
      assert.equal(admitted.statusCode, 202, admitted.body);
      bindDeployer = {
        id,
        deployed: admitted,
        async revoke() {
          const revoked = await active.request(
            "DELETE",
            `${base}/iam/access-bindings/${deployGrant.json().data.id}`,
          );
          assert.equal(revoked.statusCode, 204, revoked.body);
        },
      };
    }
    const deployed = deployer?.deployed ?? bindDeployer?.deployed ?? (await deploy());
    await deployer?.revoke();
    if (scenario.kind === "missing-git") {
      assert.equal(deployed.statusCode, 409, deployed.body);
      assert.equal(deployed.json().error.code, "RESOURCE_CONFLICT");
      assert.match(
        deployed.json().error.message,
        /^Strands Box does not list github\.com:443 in policy\.network\.endpoints\./u,
      );
      const saved = await state.read((view) => view.revisions.listRevisions(namespaceId, agentId));
      assert.deepEqual(saved, []);
      return;
    }
    assert.equal(deployed.statusCode, 202, deployed.body);
    const revisionId: string = deployed.json().data.id;

    const revision = await active.boxed.transact((unit) =>
      unit.revisions.findRevision(namespaceId, agentId, revisionId),
    );
    assert.ok(revision);
    assert.deepEqual(revision.executionAdmission, { version: 8, mode: "standalone" });
    const deployment = revision.credentialDeployment;
    assert.ok(deployment);
    assert.deepEqual(deployment.bindings.map(({ consumer }) => consumer.kind).sort(), [
      ...(directSourceId ? ["credential_source"] : []),
      "model",
      "repository",
    ]);
    // The Source can publish. Only the configured API endpoint admits REST on this revision.
    const api = omit !== "api.github.com";
    const request = (host: string, method: "GET" | "POST", path: string) => ({
      subject: "agent",
      host,
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method, path },
    });
    const modelRoute = request("api.openai.com", "POST", "/v1/responses");
    const gitPath = `/${fixtureRepository}.git`;
    const repository = [
      request("github.com", "GET", `${gitPath}/info/refs`),
      request("github.com", "POST", `${gitPath}/git-upload-pack`),
      request("github.com", "POST", `${gitPath}/git-receive-pack`),
      ...(api ? [request("api.github.com", "POST", `/repos/${fixtureRepository}/pulls`)] : []),
      ...(api && scenario.kind === "discovery"
        ? [request("api.github.com", "POST", `/repos/${fixtureRepository}/issues`)]
        : []),
    ];
    const metadata = api ? [request("api.github.com", "GET", `/repos/${fixtureRepository}`)] : [];
    const directRoute = request("api.github.com", "GET", "/user");
    const directBinding = deployment.bindings.find(
      ({ consumer }) => consumer.kind === "credential_source",
    );
    const expected = [
      modelRoute,
      ...metadata,
      ...(directSourceId ? [directRoute] : []),
      ...repository,
    ];
    assert.deepEqual(deployment.networkAccessPolicy.allowed, expected);
    const authenticated = (match: ReturnType<typeof request>) => ({
      ...match,
      presentation: { header: "authorization" },
    });
    assert.deepEqual(deployment.injectionPolicies, [
      { bindingRef: "model", allowedRequests: [authenticated(modelRoute)] },
      { bindingRef: "repository", allowedRequests: repository.map(authenticated) },
      ...(directBinding
        ? [{ bindingRef: directBinding.bindingRef, allowedRequests: [authenticated(directRoute)] }]
        : []),
    ]);

    // Stored revision passes Compute execution admission validation cleanly.
    active.runtime.computeDriver.validateExecutionAdmission!(revision, "stored");

    // TokenService currentSourceVersion works for both static and github-app-installation Sources.
    const repoBinding = deployment.bindings.find(({ consumer }) => consumer.kind === "repository")!;
    assert.equal(revision.harnessAuth?.method, "credential_source");
    assert.ok(revision.harnessAuth.tokenServiceInstanceId !== undefined);
    const instanceId = revision.harnessAuth.tokenServiceInstanceId;
    const modelBinding = deployment.bindings.find(({ consumer }) => consumer.kind === "model")!;
    const boxOwner = active.owner;
    assert.ok(boxOwner instanceof OCCTokenServiceDriver);
    const modelVersion = await boxOwner.currentSourceVersion(
      { sourceRef: modelBinding.sourceRef, tokenServiceInstanceId: instanceId },
      t.signal,
    );
    const source = { sourceRef: repoBinding.sourceRef, tokenServiceInstanceId: instanceId };
    const repoVersion = await boxOwner.currentSourceVersion(source, t.signal);
    assert.ok(typeof modelVersion === "string" && modelVersion.length > 0);
    assert.ok(typeof repoVersion === "string" && repoVersion.length > 0);

    // Dedicated Codex enables the github-repository-rest skill for subject:"agent" PR publication.
    const projected = Reflect.get(active.runtime.computeDriver, "projectGatewayRevision").call(
      active.runtime.computeDriver,
      revision,
      undefined,
    ) as {
      nativeConfiguration: {
        skills?: {
          load?: { extraDirs?: readonly string[] };
          entries?: Record<string, { enabled?: boolean }>;
        };
      };
    };
    const skills = projected.nativeConfiguration.skills;
    assert.equal(skills?.entries?.github?.enabled, false);
    const restSkill = "/usr/local/lib/oce/skills/github-repository-rest";
    assert.equal(skills?.load?.extraDirs?.includes(restSkill) ?? false, api);
    assert.equal(skills?.entries?.["github-repository-rest"]?.enabled !== false, api);

    const sandbox = active.runtime.sandboxDriver;
    assert.ok(sandbox instanceof StrandsBoxSandboxDriver);
    const attachHarness = async (
      box = active.runtime,
      retainedObjects?: Awaited<
        ReturnType<typeof attachStagedBoxKubernetesHarness>
      >["retainedObjects"],
    ) => {
      const namespace = await state.read((view) => view.namespaces.findNamespace(namespaceId));
      assert.ok(namespace?.status === "ready");
      return attachStagedBoxKubernetesHarness(t, {
        box,
        ...(retainedObjects && { retainedObjects }),
        namespaceId,
        kubernetesNamespace: k8sNamespace,
        namespaceObject,
        placedNamespace: { ...namespace, name: k8sNamespace, status: namespace.status },
        agentId,
        revision,
        core,
      });
    };
    const sourceId = repoBinding.sourceRef.id;
    const storageFor = (id: string) => ({
      installationId: controller.installation.id,
      id: JSON.stringify(["token_service", instanceId, "credential_source", namespaceId, id]),
    });
    const storage = storageFor(sourceId);
    const readReceipt = (id = sourceId) =>
      store.withValue(storageFor(id), async (value) => decodeGitHubAppSourceCredential(value));
    if (scenario.kind !== "renewal") {
      const harness = await attachHarness();
      const receipt = await readReceipt();
      assert.equal(receipt.version, repoVersion);
      const deadline = Date.parse(receipt.expiresAt);
      assert.ok(deadline < Date.parse(receipt.providerExpiresAt));
      const releaseName = `${harness.harnessName}-release`;
      const materialName = `${harness.harnessName}-material`;
      const release = () => harness.getObject("ConfigMap", releaseName);
      const materialUid = () => harness.getObject("Secret", materialName)?.metadata?.uid;
      const assertSeed = () => {
        const material = harness.getObject("Secret", materialName);
        assert.ok(material && "data" in material);
        const data = asRecord(material.data);
        const payload = data?.["material.json"];
        assert.ok(data && typeof payload === "string");
        const seed = asRecord(JSON.parse(Buffer.from(payload, "base64").toString("utf8")));
        assert.ok(seed);
        const deliveries = seed.deliveries;
        assert.ok(Array.isArray(deliveries) && deliveries.length === (directSourceId ? 3 : 2));
        if (directSourceId) {
          assert.ok(
            deliveries.some((delivery) => asRecord(delivery)?.sourceId === directSourceId),
            "direct Source must be in the prepared material",
          );
        }
        const [git, model] = [sourceId, modelSourceId].map((id) =>
          deliveries.map(asRecord).find((delivery) => delivery?.sourceId === id),
        );
        assert.equal(git?.version, receipt.version);
        assert.ok(git && git.value === receipt.credential);
        assert.equal(git.expiresAt, receipt.expiresAt);
        assert.equal(model?.version, modelVersion);
        assert.equal(model?.expiresAt, undefined);
        return { data, payload, seed, git };
      };
      const settled = (key: string) =>
        waitFor(key, async () => {
          const work = await state.read((view) => view.operations.findWork(key));
          return work && work.state !== "queued" && work.state !== "claimed" ? work : undefined;
        });
      // Advance only the time at which the Worker's own maintenance row can be claimed.
      const dueMaintenance = async () => {
        const due = await pool.query<{ idempotency_key: string }>(
          `UPDATE occ.controller_work SET available_at=clock_timestamp()
             WHERE namespace_id=$1 AND revision_id=$2
               AND starts_with(idempotency_key,$3) AND state='queued'
             RETURNING idempotency_key`,
          [namespaceId, revisionId, `agent_revision:${revisionId}:maintenance:`],
        );
        assert.equal(due.rowCount, 1);
        return due.rows[0]!.idempotency_key;
      };
      let changed = false;
      const settledAfterChange = callbackGate<Readonly<Record<string, unknown>>>(
        "Worker settled after staged authority change",
      );
      let draining: Promise<void> | undefined;
      const worker =
        liveWorker ??
        makeWorker((event) => {
          if (
            changed &&
            event.event === "worker.completed" &&
            event.workId === `agent_revision:${revisionId}:reconcile`
          ) {
            if (scenario.kind === "recheck" && scenario.change === "rollback") {
              // Isolate this attempt. A later, authorized retry could legitimately write.
              draining = worker.stopLoop();
              void draining.catch(() => {});
            }
            settledAfterChange.resolve(event);
          }
        });
      if (scenario.kind === "recheck" && scenario.change === "rollback") {
        const releasing = scenario.during === "release-auth";
        const preparing = scenario.stage === "compute";
        const enclosing = scenario.stage !== "prepare";
        const workKey = `agent_revision:${revisionId}:reconcile`;
        const grants = async () =>
          (await state.read((view) => view.iamPolicy.listAccessBindings(namespaceId))).filter(
            (entry) =>
              entry.subjectId === delegateDeployer &&
              entry.resourceKind === "credential_source" &&
              entry.resourceId === modelSourceId,
          );
        const before = await grants();
        assert.equal(before.length, 1);
        const authenticated = callbackGate("authenticated SDK request before prepare rollback");
        const resume = callbackGate("verified rollback before resuming the staged write");
        let sdkStarted = false;
        let verifiedRollback = false;
        let faultFailure: unknown;
        let handoffClaim: string | undefined;
        let driverStarts = 0;
        const posts = await harness.observeStagedCreate(
          scenario.during,
          async () => {
            authenticated.resolve();
            await resume.reached();
          },
          () => {
            sdkStarted = true;
            if (enclosing && !verifiedRollback) {
              faultFailure = new Error("SDK started before the enclosing rollback was verified");
            }
          },
        );

        // Tag only the selected transaction. The later POST fence and the Worker's
        // other transactions run normally, even when the original claim stays live.
        const selected = new AsyncLocalStorage<boolean>();
        type Dispatch = NonNullable<CredentialDeploymentContext["dispatchStagedWrite"]>;
        const markPrepare = (dispatch: Dispatch | undefined): Dispatch => {
          assert.ok(dispatch);
          return (send) => selected.run(true, () => dispatch(send));
        };
        const matchingClaimToken = (args: readonly unknown[]) => {
          const claim = asRecord(args[0]);
          if (
            changed ||
            !claim ||
            claim.idempotencyKey !== workKey ||
            asRecord(args[1])?.id !== revisionId
          ) {
            return undefined;
          }
          const token = claim.claimToken;
          assert.ok(typeof token === "string" && token.length > 0);
          return token;
        };
        if (preparing) {
          // bindAgent uses the same dispatch earlier in the pass. The Worker marks
          // preparation immediately before dispatching Compute, before any Proxy fence.
          assert.ok(revision.sandboxPolicy?.repositoryNetworkPolicy);
          type DispatchArgs = Parameters<(typeof worker)["withRevisionDispatch"]>;
          const target = worker as unknown as {
            withRevisionDispatch: (...args: DispatchArgs) => Promise<unknown>;
          };
          const dispatch = target.withRevisionDispatch.bind(target);
          t.mock.method(target, "withRevisionDispatch", (...args: DispatchArgs) => {
            const token = matchingClaimToken(args);
            if (token === undefined || Reflect.get(worker, "preparedThisPass") !== revisionId) {
              return dispatch(...args);
            }
            handoffClaim = token;
            return selected.run(true, () => dispatch(...args));
          });
        } else if (enclosing) {
          // With these static model and GitHub App Sources, the first matching fence is
          // the Driver handoff. Tag it before it invokes the Driver so a fix can suppress
          // the Driver entirely. A later custody/prepare fence must never select itself.
          type FenceArgs = Parameters<(typeof worker)["withStagedHandoffFence"]>;
          const target = worker as unknown as {
            withStagedHandoffFence: (...args: FenceArgs) => Promise<unknown>;
          };
          const fence = target.withStagedHandoffFence.bind(target);
          t.mock.method(target, "withStagedHandoffFence", (...args: FenceArgs) => {
            const token = matchingClaimToken(args);
            if (token === undefined || args[2] !== releasing) {
              return fence(...args);
            }
            handoffClaim = token;
            return selected.run(true, () => fence(...args));
          });
        }

        if (enclosing) {
          // Do not wait for nested locks, SDK discovery or authentication while the
          // outer transaction owns the claim. Only an already-started Driver waits.
          const pause = async () => {
            driverStarts++;
            try {
              assert.ok(changed && handoffClaim, "Driver belongs to the selected handoff");
              await resume.reached();
              assert.ok(verifiedRollback, "rollback must precede nested work");
            } catch (error) {
              // The Worker handles Driver failures. Surface a broken gate to the test too.
              faultFailure ??= error;
              throw error;
            }
          };
          if (preparing) {
            const compute = active.runtime.computeDriver;
            assert.ok(compute instanceof KubernetesComputeDriver);
            const prepare = compute.prepareRevision.bind(compute);
            t.mock.method(
              compute,
              "prepareRevision",
              async (...args: Parameters<typeof prepare>) => {
                if (args[0].id === revisionId) {
                  await pause();
                }
                return prepare(...args);
              },
            );
          } else if (releasing) {
            const compute = active.runtime.computeDriver;
            assert.ok(compute instanceof KubernetesComputeDriver);
            const activate = compute.activateRevision.bind(compute);
            t.mock.method(
              compute,
              "activateRevision",
              async (...args: Parameters<typeof activate>) => {
                if (args[0].id === revisionId) {
                  await pause();
                }
                return activate(...args);
              },
            );
          } else {
            const proxy = active.boxed.selectedDriver("credential_proxy");
            const configure = proxy.configureDeployment.bind(proxy);
            t.mock.method(
              proxy,
              "configureDeployment",
              async (...args: Parameters<typeof configure>) => {
                if (args[0].revision.id === revisionId) {
                  await pause();
                }
                return configure(...args);
              },
            );
          }
        } else if (releasing) {
          const activate = sandbox.activateStagedHarness.bind(sandbox);
          t.mock.method(
            sandbox,
            "activateStagedHarness",
            (context: Parameters<typeof activate>[0]) =>
              activate(
                context.revision.id === revisionId
                  ? { ...context, dispatchStagedWrite: markPrepare(context.dispatchStagedWrite) }
                  : context,
              ),
          );
        } else {
          const proxy = active.boxed.selectedDriver("credential_proxy");
          const configure = proxy.configureDeployment.bind(proxy);
          t.mock.method(
            proxy,
            "configureDeployment",
            (context: Parameters<typeof configure>[0], input: Parameters<typeof configure>[1]) =>
              configure(
                context.revision.id === revisionId
                  ? { ...context, dispatchStagedWrite: markPrepare(context.dispatchStagedWrite) }
                  : context,
                input,
              ),
          );
        }

        const workerState: unknown = Reflect.get(worker, "state");
        assert.ok(workerState instanceof PostgresPlatformState);
        const transact = workerState.transactWithQueue.bind(workerState);
        t.mock.method(
          workerState,
          "transactWithQueue",
          async (...[work, options]: Parameters<typeof transact>) => {
            if (!selected.getStore() || changed) {
              return transact(work, options);
            }
            changed = true;
            let claimToken: string | undefined;
            let xid: string | undefined;
            try {
              return await transact(async (unit, queue) => {
                await work(unit, queue);
                const claimed = await queue.findWork(workKey);
                assert.ok(claimed?.claimToken && claimed.leaseActive);
                claimToken = claimed.claimToken;
                if (enclosing) {
                  assert.ok(claimToken === handoffClaim, "the selected handoff owns this claim");
                }
                const id = await workerState.queryInTransaction(
                  unit,
                  "SELECT pg_current_xact_id()::text AS xid",
                );
                xid = (id.rows[0] as { xid: string }).xid;
                if (releasing) {
                  assertSeed();
                  assert.equal(release(), undefined);
                }
                // Only the prepare regression can start SDK authentication by this point.
                // The enclosing rollback gates the Driver earlier, before any nested locks.
                if (!enclosing && sdkStarted) {
                  await authenticated.reached();
                }
                assert.deepEqual(posts, []);
                // Fail a real statement after the Worker's decision and heartbeat.
                // The transaction owner must roll back before the blocked call resumes.
                await workerState.queryInTransaction(unit, "SELECT 1 / 0");
                assert.fail("the selected transaction should have failed");
              }, options);
            } catch (error) {
              try {
                assert.equal(
                  asRecord(error)?.code,
                  "22012",
                  "expected PostgreSQL division by zero",
                );
                assert.ok(xid && claimToken);
                const rolledBack = await pool.query("SELECT pg_xact_status($1::xid8) AS status", [
                  xid,
                ]);
                assert.equal(rolledBack.rows[0]?.status, "aborted");
                const live = await state.read((view) => view.operations.findWork(workKey));
                assert.ok(live?.leaseActive && live.claimToken === claimToken);
                assert.deepEqual(
                  await grants(),
                  before,
                  "the original model grant must still exist",
                );
                verifiedRollback = true;
              } catch (verificationError) {
                faultFailure = verificationError;
              }
              throw error;
            } finally {
              resume.resolve();
            }
          },
        );
        try {
          await worker.start();
          const settled = await settledAfterChange.reached();
          await draining;
          if (faultFailure) {
            throw faultFailure;
          }
          assert.ok(verifiedRollback, "the selected transaction must really roll back");
          assert.equal(settled.revisionId, revisionId);
          if (enclosing) {
            assert.ok(driverStarts <= 1, "no second Driver handoff for the same revision");
            if (posts.length > 0) {
              // A regression must be the selected authenticated write from this attempt,
              // after rollback. A duplicate or a different endpoint is a separate fault.
              assert.equal(driverStarts, 1);
              assert.equal(sdkStarted, true);
              assert.equal(releasing ? harness.releaseCreates() : harness.materialCreates(), 1);
              const collection = releasing ? "configmaps" : "secrets";
              assert.deepEqual(posts, [`/api/v1/namespaces/${k8sNamespace}/${collection}`]);
            }
          }
          assert.deepEqual(
            posts,
            [],
            `no authenticated ${releasing ? "release" : "material"} POST after ${scenario.stage} rollback`,
          );
          assert.notEqual(settled.outcome, "success");
          assert.equal(harness.materialCreates(), releasing ? 1 : 0);
          assert.equal(harness.releaseCreates(), 0);
          assert.equal(release(), undefined);
          if (!releasing) {
            assert.equal(materialUid(), undefined);
          }
          assert.equal(sdkStarted, false, "the failed checkpoint must prevent SDK preparation");
        } finally {
          resume.resolve();
          await worker.stop();
        }
        return;
      }
      if (scenario.kind === "recheck") {
        if (scenario.change === "withdraw-model" || scenario.change === "withdraw-direct") {
          const targetId = scenario.change === "withdraw-model" ? modelSourceId : directSourceId!;
          const compute = active.runtime.computeDriver;
          assert.ok(compute instanceof KubernetesComputeDriver);
          try {
            await worker.start();
            const work = await settled(`agent_revision:${revisionId}:reconcile`);
            assert.equal(work.state, "succeeded", work.reasonCode ?? "initial release");
            assert.equal(
              (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
                ?.activeRevisionId,
              revisionId,
            );
            assertSeed();
            assert.ok(release()?.metadata?.uid);
          } finally {
            await worker.stop();
          }
          // Only the published revision can be withdrawn. Let the real retained
          // Harness finish preparation, then admit withdrawal while maintenance
          // still holds the Agent claim and before it can dispatch activation.
          const prepare = compute.prepareRevision.bind(compute);
          const activate = t.mock.method(compute, "activateRevision");
          const completed = callbackGate<{ drained: Promise<void>; code: unknown }>(
            "Box maintenance refused after withdrawal",
          );
          t.mock.method(compute, "prepareRevision", async (...args: Parameters<typeof prepare>) => {
            const result = await prepare(...args);
            await completed.run(async () => {
              assert.equal(args[0].id, revisionId);
              assert.equal(args[1]?.existingHarnessOnly, true);
              const withdrawal = await active.request(
                "POST",
                `${agentPath}/credential-sources/${targetId}/withdraw`,
              );
              assert.equal(withdrawal.statusCode, 202, withdrawal.body);
              assert.equal(withdrawal.json().data.revisionId, revisionId);
              assert.equal(withdrawal.json().data.credentialSourceId, targetId);
              assert.equal(withdrawal.json().data.state, "pending");
              assert.equal(withdrawal.json().data.withdrawalInProgress, true);
              changed = true;
            });
            return result;
          });
          const key = await dueMaintenance();
          const maintenance = makeWorker((event) => {
            if (event.event === "worker.completed" && event.workId === key) {
              const drained = maintenance.stopLoop();
              void drained.catch(() => {});
              completed.resolve({ drained, code: event.code });
            }
          });
          try {
            await maintenance.start();
            const pass = await completed.reached();
            await pass.drained;
            assert.ok(changed, "withdrawal must be admitted during maintenance");
            assert.equal(pass.code, "DEPENDENCY_UNAVAILABLE");
            assert.equal(activate.mock.callCount(), 0, "no activation after pending withdrawal");
            assert.equal(harness.releaseCreates(), 1, "only the original release was created");
          } finally {
            await maintenance.stop();
          }
          return;
        }
        const triggerChange = async () => {
          if (changed) {
            return;
          }
          if (scenario.change === "retain-actor-model") {
            // Keep the exact grant that the paired case removes.
            changed = true;
            return;
          } else if (scenario.change === "stop" || scenario.change === "supersede") {
            assertSeed();
            const next =
              scenario.change === "stop"
                ? await active.request("POST", `${agentPath}/stop`)
                : await active.request("POST", `${agentPath}/deploy`, {});
            assert.equal(next.statusCode, 202, next.body);
            if (scenario.change === "supersede") {
              assert.ok(next.json().data.id);
              assert.notEqual(next.json().data.id, revisionId);
              const newest = await state.read(async (view) =>
                (await view.revisions.listRevisionMetadata(namespaceId, agentId)).at(-1),
              );
              assert.equal(newest?.id, next.json().data.id);
            } else {
              const stopped = await state.read((view) =>
                view.agents.findAgent(namespaceId, agentId),
              );
              assert.equal(stopped?.desiredRuntimeState, "stopped");
            }
          } else if (scenario.change === "downgrade-repo") {
            const updated = await active.request("PATCH", `${base}/agents/${agentId}`, {
              configurationId: configRes.json().data.id,
              repositoryAccess: repositoryAccess("read"),
            });
            assert.equal(updated.statusCode, 200, updated.body);
            const saved = await state.read((view) => view.agents.findAgent(namespaceId, agentId));
            assert.equal(saved?.repositoryAccess?.repositories[0]?.access, "read");
          } else {
            const subjectId =
              scenario.change === "revoke-actor-model"
                ? delegateDeployer
                : revision.servicePrincipalId;
            const targetId = scenario.change === "revoke-actor-model" ? modelSourceId : sourceId;
            const bindings = await state.read(({ iamPolicy }) =>
              iamPolicy.listAccessBindings(namespaceId),
            );
            const exact = bindings.filter(
              (binding) =>
                binding.subjectId === subjectId &&
                binding.resourceKind === "credential_source" &&
                binding.resourceId === targetId,
            );
            assert.equal(exact.length, 1, "expected one exact Source IAM binding");
            const revoked = await active.request(
              "DELETE",
              `${base}/iam/access-bindings/${exact[0]!.id}`,
            );
            assert.equal(revoked.statusCode, 204, revoked.body);
          }
          changed = true;
        };
        let posts: readonly string[] = [];
        if (scenario.during === "queued") {
          await triggerChange();
        } else if (
          scenario.during === "sdk-auth" ||
          scenario.during === "stored" ||
          scenario.during === "release-auth"
        ) {
          posts = await harness.observeStagedCreate(scenario.during, () =>
            settledAfterChange.run(async () => {
              if (scenario.during === "stored" || scenario.during === "release-auth") {
                assertSeed();
                assert.ok(materialUid());
                assert.equal(release(), undefined);
              }
              await triggerChange();
            }),
          );
        } else if (scenario.during === "custody") {
          // The API and the Worker install separate instances of the same custody driver.
          const resolve = OCCTokenServiceDriver.prototype.resolveCredential;
          t.mock.method(
            OCCTokenServiceDriver.prototype,
            "resolveCredential",
            async function (this: OCCTokenServiceDriver, ...args: Parameters<typeof resolve>) {
              const credential = await resolve.apply(this, args);
              if (args[0].sourceRef.id === sourceId) {
                await settledAfterChange.run(triggerChange);
              }
              return credential;
            },
          );
        } else {
          const proxy = active.boxed.selectedDriver("credential_proxy");
          const configure = proxy.configureDeployment.bind(proxy);
          t.mock.method(
            proxy,
            "configureDeployment",
            async (
              context: Parameters<typeof configure>[0],
              input: Parameters<typeof configure>[1],
            ) => {
              if (scenario.during === "material") {
                return configure(context, {
                  ...input,
                  bindings: input.bindings.map((entry) => ({
                    ...entry,
                    resolveCredential: async () => {
                      await settledAfterChange.run(triggerChange);
                      return entry.resolveCredential();
                    },
                  })),
                });
              }
              const configured = await configure(context, input);
              await settledAfterChange.run(triggerChange);
              return configured;
            },
          );
        }
        const compute = active.runtime.computeDriver;
        assert.ok(compute instanceof KubernetesComputeDriver);
        const activate = t.mock.method(compute, "activateRevision");
        const prepared =
          scenario.during === "stored"
            ? t.mock.method(active.boxed.selectedDriver("credential_proxy"), "configureDeployment")
            : undefined;
        const resolveCredentialSpy =
          scenario.during === "material"
            ? t.mock.method(OCCTokenServiceDriver.prototype, "resolveCredential")
            : undefined;
        try {
          await worker.start();
          const settled = await settledAfterChange.reached();
          assert.equal(settled.revisionId, revisionId);
          assert.ok(changed, "the selected handoff must be reached");
          const activated = activate.mock.calls.some(
            ({ arguments: [revision] }) => revision.id === revisionId,
          );
          if (scenario.during === "release-auth") {
            assert.ok(
              activated,
              "the Worker must enter activation for this revision before release authentication",
            );
            assert.equal(harness.materialCreates(), 1);
          }
          if (scenario.change === "retain-actor-model") {
            const collection = scenario.during === "release-auth" ? "configmaps" : "secrets";
            assert.deepEqual(posts, [`/api/v1/namespaces/${k8sNamespace}/${collection}`]);
            assert.equal(harness.materialCreates(), 1);
            assertSeed();
            assert.equal(harness.releaseCreates(), 1);
            assert.ok(release()?.metadata?.uid);
            return;
          }
          if (
            scenario.during === "queued" ||
            scenario.during === "material" ||
            scenario.during === "custody"
          ) {
            assert.equal(
              harness.materialCreates(),
              0,
              "no material Secret create after authority loss",
            );
            assert.equal(materialUid(), undefined, "no material Secret after authority loss");
          }
          if (scenario.during === "release-auth") {
            assert.deepEqual(posts, [], "the final dispatch check must refuse the release POST");
          } else if (scenario.during === "sdk-auth") {
            assert.deepEqual(posts, [], "the final dispatch check must refuse the material POST");
            assert.equal(harness.materialCreates(), 0);
            assert.equal(materialUid(), undefined);
          } else if (scenario.during === "stored") {
            assert.deepEqual(posts, [`/api/v1/namespaces/${k8sNamespace}/secrets`]);
            assert.equal(harness.materialCreates(), 1);
            // The Driver recovered the lost reply. The Worker must independently refuse
            // activation even though material preparation succeeded.
            assert.equal(prepared?.mock.callCount(), 1);
            assert.ok(await prepared?.mock.calls[0]?.result);
          }
          if (resolveCredentialSpy !== undefined) {
            assert.equal(
              resolveCredentialSpy.mock.callCount(),
              0,
              "withdrawn or unauthorized Sources must never export credentials into Worker memory",
            );
          }
          if (scenario.during !== "release-auth") {
            assert.equal(
              activated,
              false,
              "the Worker must not dispatch activation of the stale revision",
            );
          }
          assert.equal(harness.releaseCreates(), 0, "no release ConfigMap after authority loss");
          assert.equal(release(), undefined);
          if (scenario.change === "revoke-actor-model" || scenario.change === "revoke-agent-repo") {
            const expectedPrincipalId =
              scenario.change === "revoke-actor-model"
                ? delegateDeployer
                : revision.servicePrincipalId;
            const expectedSourceId =
              scenario.change === "revoke-actor-model" ? modelSourceId : sourceId;
            const events = await state.transact((unit) => unit.audit.list());
            const denial = events.find(
              (event) =>
                event.kind === "authorization_denial" &&
                event.namespaceId === namespaceId &&
                event.details?.revisionId === revisionId &&
                event.authorization?.principalId === expectedPrincipalId &&
                event.authorization?.action === "operate" &&
                event.authorization?.resource.kind === "credential_source" &&
                event.authorization?.resource.id === expectedSourceId,
            );
            assert.ok(
              denial,
              `expected persisted authorization_denial for ${expectedPrincipalId} on ${expectedSourceId}`,
            );
          }
        } finally {
          await worker.stop();
        }
        return;
      }
      if (scenario.kind === "discovery") {
        assert.ok(liveClient);
        const reconcile = `agent_revision:${revisionId}:reconcile`;
        const removal = repositoryRemovalWorkKey(revisionId);
        if (race) {
          const compute = active.runtime.computeDriver;
          assert.ok(compute instanceof KubernetesComputeDriver);
          const activation = t.mock.method(compute, "activateRevision");
          const paused = callbackGate(`Box before ${scenario.when}`);
          const proceed = Promise.withResolvers<void>();
          if (scenario.when === "publication") {
            // Stop between real preparation and publication.
            const prepare = compute.prepareRevision.bind(compute);
            t.mock.method(
              compute,
              "prepareRevision",
              async (...args: Parameters<typeof prepare>) => {
                const result = await prepare(...args);
                paused.resolve();
                await proceed.promise;
                return result;
              },
            );
          } else {
            // The last discovery after publication precedes the activation handoff.
            beforeIssue = async () => {
              const agent = await state.read((view) => view.agents.findAgent(namespaceId, agentId));
              if (agent?.activeRevisionId === revisionId) {
                paused.resolve();
                await proceed.promise;
              }
            };
          }
          try {
            resume.resolve();
            await paused.reached();
            await state.transact(async (unit) => {
              // Take the same Namespace key and Agent locks as withdrawal, then
              // let the Worker finish its earlier checks and wait on those locks.
              const held = await state.queryInTransaction(
                unit,
                "SELECT pg_backend_pid() AS pid FROM occ.namespaces WHERE id=$1 FOR KEY SHARE",
                [namespaceId],
              );
              const { pid } = held.rows[0] as { pid: number };
              await unit.agents.lockAgent(namespaceId, agentId);
              proceed.resolve();
              await waitFor("Worker to wait for the withdrawing transaction", async () => {
                // Publication has already updated the claim heartbeat. Dispatch
                // takes the Namespace lock first. An earlier read cannot satisfy either wait.
                const blocked = await pool.query(
                  `SELECT 1 FROM pg_stat_activity a
                   WHERE application_name=$1 AND $2=ANY(pg_blocking_pids(a.pid))
                     AND query LIKE '%FROM occ.namespaces%FOR UPDATE%'
                     AND EXISTS (
                       SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND l.granted
                       AND l.relation='occ.controller_work'::regclass AND l.mode='RowExclusiveLock'
                     ) = $3`,
                  [workerName, pid, scenario.when === "publication"],
                );
                return blocked.rowCount ? true : undefined;
              });
              // Keep every current grant intact, as after reapproval. Only the
              // committed removal records that this revision lost its authority.
              await unit.repositorySessions.withdrawFinite(
                { namespaceId, agentId, revisionId },
                new Date().toISOString(),
              );
            });
          } finally {
            proceed.resolve();
          }
          const first = await waitFor("first reconcile result", async () => {
            const result = await pool.query(
              `SELECT details->>'reasonCode' AS reason FROM occ.audit_events
               WHERE namespace_id=$1 AND resource_id=$2 AND action='reconcile'
                 AND details->>'workId'=$3 AND details ? 'reasonCode'
               ORDER BY occurred_at LIMIT 1`,
              [namespaceId, revisionId, reconcile],
            );
            return result.rows[0]?.reason;
          });
          assert.equal(first, "REPOSITORY_BINDING_UNAVAILABLE");
          if (scenario.when === "publication") {
            assert.equal(
              (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
                ?.activeRevisionId,
              undefined,
            );
          }
          assert.equal(activation.mock.callCount(), 0);
          assert.equal(release(), undefined);
          return;
        }
        if (scenario.when === "bind-agent") {
          assert.ok(bindDeployer && liveWorker);
          resume.resolve();
          const initial = await settled(reconcile);
          assert.equal(initial.state, "succeeded", initial.reasonCode ?? "initial release");
          assert.equal(
            (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
              ?.activeRevisionId,
            revisionId,
          );
          await liveWorker.stop();
          stopLiveWorker = undefined;

          let targetBinds = 0;
          const bindAgentSpy = async ({ namespace, agent }: ComputeAgentBinding) => {
            if (namespace.id === namespaceId && agent.id === agentId) {
              targetBinds++;
            }
          };
          assert.ok(Reflect.set(active.runtime.computeDriver, "bindAgent", bindAgentSpy));
          t.after(() => {
            Reflect.deleteProperty(active.runtime.computeDriver, "bindAgent");
          });
          let revokedDeploy = false;
          // Let both admission and the staged repository check finish their IAM reads.
          // Remove the real grant after checking this Source, before the Worker binds Compute.
          const checkScope = OCCTokenServiceDriver.prototype.assertCurrentGitHubAppSourceScope;
          t.mock.method(
            OCCTokenServiceDriver.prototype,
            "assertCurrentGitHubAppSourceScope",
            async function (this: OCCTokenServiceDriver, source: Parameters<typeof checkScope>[0]) {
              const result = await checkScope.call(this, source);
              if (!revokedDeploy && source.id === sourceId) {
                await bindDeployer.revoke();
                revokedDeploy = true;
              }
              return result;
            },
          );
          const completed = callbackGate<{ drained: Promise<void>; code: unknown }>(
            "denied maintenance commit",
          );
          const maintenanceWorker = createControllerWorker({
            pool: new pg.Pool({ connectionString: databaseUrl }),
            drivers: withInstallationSecret(active.runtime, driver),
            githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
            pollIntervalMs: 15,
            maxAttempts: 5,
            emit(event) {
              if (event.event === "worker.completed" && event.workId === key) {
                // Stop taking claims before retirement can legitimately bind this same Agent.
                const drained = maintenanceWorker.stopLoop();
                void drained.catch(() => {});
                completed.resolve({ drained, code: event.code });
              }
            },
          });
          const key = await dueMaintenance();
          try {
            await maintenanceWorker.start();
            const pass = await completed.reached();
            await pass.drained;
            assert.equal(pass.code, "AUTHORIZATION_DENIED");
            const denied = await settled(key);
            assert.ok(revokedDeploy, "expected deployer IAM revocation before bindAgent fence");
            assert.equal(denied.state, "failed_permanent");
            assert.equal(
              denied.reasonCode,
              "AUTHORIZATION_DENIED",
              "bindAgent IAM denial must not be swallowed into COMPUTE_BINDING_INCOMPLETE",
            );
            assert.equal(targetBinds, 0, "the denied maintenance pass must not bind the Agent");
            const events = await state.transact((unit) => unit.audit.list());
            const auditDenial = events.find(
              (event) =>
                event.kind === "authorization_denial" &&
                event.namespaceId === namespaceId &&
                event.details?.revisionId === revisionId &&
                event.authorization?.principalId === bindDeployer.id &&
                event.authorization?.action === "deploy" &&
                event.authorization?.resource.kind === "agent" &&
                event.authorization?.resource.id === agentId,
            );
            assert.ok(
              auditDenial,
              `expected persisted authorization_denial for ${bindDeployer.id} on ${agentId}`,
            );
          } finally {
            await maintenanceWorker.stop();
          }
          return;
        }
        if (scenario.when !== "serving") {
          // GitHub has reassigned the reviewed path to a different immutable ID.
          github.setRepositories([{ repository: fixtureRepository, repositoryId: "983" }]);
          if (scenario.when === "queued") {
            // A ready exact Source already exists. Reuse must still discover loss,
            // persist withdrawal on refusal and leave the original candidate fenced.
            const denied = await active.request("POST", `${agentPath}/deploy`, {});
            assert.equal(denied.statusCode, 409, denied.body);
            assert.equal(
              (await state.read((view) => view.revisions.listRevisions(namespaceId, agentId)))
                .length,
              1,
            );
            assert.ok(await state.read((view) => view.operations.findWork(removal)));
            github.setRepositories([
              { repository: fixtureRepository, repositoryId: fixtureRepositoryId },
            ]);
            await changeAccess(liveClient, "publish");
          }
          resume.resolve();
          const failed = await settled(reconcile);
          assert.equal(
            failed.state,
            "failed_permanent",
            failed.reasonCode ?? "withdrawn deployment",
          );
          assert.ok(await state.read((view) => view.operations.findWork(removal)));
          assert.equal(release(), undefined);
          assert.equal(
            (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
              ?.activeRevisionId,
            undefined,
          );
        } else {
          resume.resolve();
          const initial = await settled(reconcile);
          assert.equal(initial.state, "succeeded", initial.reasonCode ?? "initial release");
          assert.ok(release());
          const { git } = assertSeed();
          assert.ok(github.authorize("Bearer " + String(git.value)));
          const token = github.issuesOfTokens.find(
            (x) => x.index === github.authenticationAttempts.at(-1)?.tokenIndex,
          );
          assert.ok(token);
          assert.equal(token.permissions.issues, api ? "write" : undefined);
          if (scenario.reduction === "installation") {
            // The same repository is granted Read under a Namespace-scoped Client.
            // That local edit must not reduce Write or PR publication on the original Client.
            const saved = await active.request(
              "GET",
              `/credential-clients/${liveClient}/github-app/installations?savedOnly=true`,
            );
            assert.equal(saved.statusCode, 200, saved.body);
            const editingClient = await register(active, {
              namespaceId,
              displayName: "Namespace reader",
              registrationId: randomUUID(),
              installations: saved.json().data.approved,
            });
            await changeAccess(editingClient, "read");
            const stillAllowed = await active.request(
              "POST",
              `${base}/credential-sources/${sourceId}/rotate`,
            );
            assert.equal(stillAllowed.statusCode, 200, stillAllowed.body);
            assert.equal(github.issuesOfTokens.at(-1)?.permissions.pull_requests, "write");
            assert.equal(await state.read((view) => view.operations.findWork(removal)), undefined);
            await updatePolicy(editingClient, {
              installationLimits: [{ ...identity, access: "read" }],
            });
            assert.ok(await state.read((view) => view.operations.findWork(removal)));
            // Removing the cap must not restore previously withdrawn Write or PR access.
            await updatePolicy(editingClient, {
              installationLimits: [{ ...identity, access: null }],
            });
            const pair = {
              githubAppClientId: liveClient,
              githubInstallationId: fixtureInstallationId,
            };
            const options = await active.request(
              "GET",
              `${agentPath}/repository-options?${new URLSearchParams(pair)}`,
            );
            assert.equal(options.statusCode, 200, options.body);
            assert.equal(options.json().data[0].githubSelection.access, "read");
          } else {
            // A narrower API grant must stop delivery even though Git Write still fits.
            await changeAccess(liveClient, "write");
          }
          const before = github.issuesOfTokens.length;
          const rotate = await active.request(
            "POST",
            `${base}/credential-sources/${sourceId}/rotate`,
          );
          assert.equal(rotate.statusCode, 409, rotate.body);
          assert.equal(github.issuesOfTokens.length, before);
          assert.equal((await settled(removal)).state, "succeeded");
          await waitFor("withdrawn Box release", () => release() === undefined || undefined);
        }
        return;
      }
      if (scenario.kind === "rotation") {
        const proxy = active.boxed.selectedDriver("credential_proxy");
        assert.ok(proxy instanceof StrandsBoxCredentialProxyDriver);
        const notify = proxy.notifyCredentialUpdated.bind(proxy);
        const name = harness.harnessName;
        const refreshName = `${name}-refresh`;
        const prefix = `agent_revision:${revisionId}:`;
        const runMaintenance = async () => settled(await dueMaintenance());
        const releases = t.mock.method(sandbox, "activateStagedHarness");
        try {
          await worker.start();
          const initial = await settled(`${prefix}reconcile`);
          assert.equal(initial.state, "succeeded", initial.reasonCode ?? "initial release");
          const releaseUid = release()?.metadata?.uid;
          const seedUid = materialUid();
          assert.ok(releaseUid && seedUid);
          assertSeed();
          const readConfig = () => harness.getObject<V1ConfigMap>("ConfigMap", name)?.data;
          const config = { ...readConfig() };
          if (!api) {
            assert.equal(github.issuesOfTokens.at(-1)?.permissions.pull_requests, "write");
            // Git-only admission needs exactly one connect and request permit per allowed host.
            const policy = config["policy.dw"]!;
            assert.ok(policy.includes(`${gitPath}/git-receive-pack`));
            const endpoint =
              /^permit \(principal, action == Box::Action::"([^"]+)", resource\)\nwhen \{ context\.input\.host == "([^"]+)" && context\.input\.port == (\d+)(?= && | \})/mu;
            const permits = policy
              .split(";")
              .filter((rule) => /net:connect|http:request|context\.input\.host/u.test(rule))
              .map((rule) => {
                assert.equal(rule.match(/context\.input\.host/gu)?.length, 1);
                return endpoint.exec(rule)?.slice(1);
              });
            assert.deepEqual(permits, [
              ["net:connect", "api.openai.com", "443"],
              ["http:request", "api.openai.com", "443"],
              ["net:connect", "github.com", "443"],
              ["http:request", "github.com", "443"],
            ]);
            const toml = config["box.toml"]!;
            const destinations = repository.map(
              ({ host, requestPolicy }) => `${host}:443${requestPolicy.path}`,
            );
            const egressField = /^[ \t]*(?:\[egress\b|destinations\s*=|secret\.ref\s*=).*$/gmu;
            assert.deepEqual(toml.match(egressField), [
              "[egress.model]",
              'destinations = ["api.openai.com:443/v1/responses"]',
              'secret.ref = "env://OPENAI_API_KEY"',
              "[egress.github_git]",
              `destinations = ${JSON.stringify(destinations)}`,
              'secret.ref = "credsd://github_git"',
            ]);
            assert.equal(toml.includes("github_api"), false);
            const manifest = asRecord(JSON.parse(config["workload.json"]!));
            const sources = asRecord(manifest?.stockStaged)?.sources;
            assert.ok(Array.isArray(sources));
            const descriptor = sources.map(asRecord).find((entry) => entry?.sourceId === sourceId);
            assert.equal(descriptor?.rotating, true);
            assert.deepEqual(descriptor?.credsd, ["github_git"]);
          }
          const listener = harness.getObject("ConfigMap", `${name}-listener`);
          assert.ok(listener && "data" in listener);
          assert.equal(asRecord(listener.data)?.podUid, harness.podUid);
          const mints = github.issuesOfTokens.length;
          // In the late overlap, start maintenance first and pause after preparation is ready.
          // Let the real activation recheck custody while the first refresh is still blocked.
          const compute = active.runtime.computeDriver;
          assert.ok(compute instanceof KubernetesComputeDriver);
          const activate = compute.activateRevision.bind(compute);
          const entered =
            scenario.during === "activation"
              ? callbackGate<void>("retained activation")
              : undefined;
          const resume = Promise.withResolvers<void>();
          const activation = entered
            ? t.mock.method(
                compute,
                "activateRevision",
                async (...args: Parameters<typeof activate>) => {
                  assert.equal(args[0].id, revisionId);
                  assert.equal(args[1]?.existingHarnessOnly, true);
                  entered.resolve(undefined);
                  await resume.promise;
                  return activate(...args);
                },
              )
            : undefined;
          let maintenance: ReturnType<typeof runMaintenance> | undefined;
          const observed = callbackGate<Awaited<ReturnType<typeof runMaintenance>>>("overlap");
          const hook = t.mock.method(
            proxy,
            "notifyCredentialUpdated",
            async (...args: Parameters<typeof notify>) => {
              await observed.run(async () => {
                const [event] = args;
                assert.equal(event.sourceRef.id, sourceId);
                const pending = await readReceipt();
                assert.ok(event.version && pending.version === event.version);
                assert.notEqual(event.version, receipt.version);
                assert.equal(pending.deliveryPending, true);
                assert.ok(Date.now() < deadline && Date.now() < Date.parse(pending.expiresAt));
                assert.equal(harness.hasObject("Secret", refreshName), false);
                resume.resolve();
                const work = await (maintenance ?? runMaintenance());
                assert.equal(harness.hasObject("Secret", refreshName), false);
                assert.equal((await readReceipt()).deliveryPending, true);
                observed.resolve(work);
              });
              return notify(...args);
            },
          );
          const rotate = async () => {
            try {
              if (entered) {
                maintenance = runMaintenance();
                await Promise.race([
                  entered.reached(),
                  maintenance.then((work) =>
                    assert.fail(
                      `Maintenance ended before activation: ${work.state}/${work.reasonCode}`,
                    ),
                  ),
                ]);
              }
              return await active.request("POST", `${base}/credential-sources/${sourceId}/rotate`);
            } finally {
              resume.resolve();
              activation?.mock.restore();
              hook.mock.restore();
              await maintenance;
            }
          };
          const response = await rotate();
          assert.equal(hook.mock.callCount(), 1);
          const overlap = await observed.reached();
          assert.equal(
            response.statusCode,
            200,
            `Rotation after ${overlap.state}/${overlap.reasonCode}`,
          );
          assert.equal(overlap.state, "failed_permanent");
          assert.equal(overlap.reasonCode, scenario.reason);
          const stored = await readReceipt();
          assert.equal(stored.version, hook.mock.calls[0]!.arguments[0].version);
          assert.equal(stored.deliveryPending, undefined);
          const refresh = harness.getObject("Secret", refreshName);
          assert.ok(refresh && "data" in refresh);
          const encoded = asRecord(refresh.data)?.["tokens.json"];
          assert.ok(typeof encoded === "string");
          const tokens = asRecord(
            JSON.parse(Buffer.from(encoded, "base64").toString("utf8")),
          )?.tokens;
          const token = asRecord(asRecord(tokens)?.[sourceId]);
          assert.ok(
            token?.version === stored.version &&
              token.value === stored.credential &&
              token.expiresAt === stored.expiresAt,
          );

          if (scenario.during === "activation") {
            // Recheck the actual release after changing only the acknowledged refresh expiry.
            const call = releases.mock.calls[0];
            assert.ok(call);
            const context = { ...call.arguments[0], signal: t.signal };
            const data = asRecord(refresh.data);
            assert.ok(data && token);
            assert.ok(Date.parse(stored.providerExpiresAt) > Date.parse(stored.expiresAt));
            await sandbox.activateStagedHarness(context);
            token.expiresAt = stored.providerExpiresAt;
            data["tokens.json"] = Buffer.from(JSON.stringify({ tokens })).toString("base64");
            try {
              await assert.rejects(
                sandbox.activateStagedHarness(context),
                /The projected Box credential version changed/,
              );
            } finally {
              data["tokens.json"] = encoded;
            }
            await sandbox.activateStagedHarness(context);
          }

          // A stale delivery observation must preserve the release and its next maintenance.
          const next = await runMaintenance();
          assert.equal(next.state, "succeeded");
          assert.equal(next.reasonCode, "REVISION_ALREADY_ACTIVE");
          const inventory = await pool.query<{ idempotency_key: string }>(
            `SELECT idempotency_key FROM occ.controller_work WHERE namespace_id=$1 AND revision_id=$2
             AND ((starts_with(idempotency_key,$3) AND state='queued') OR starts_with(idempotency_key,$4))`,
            [namespaceId, revisionId, `${prefix}maintenance:`, `${prefix}repository_cleanup:`],
          );
          assert.equal(inventory.rowCount, 1);
          assert.ok(inventory.rows[0]!.idempotency_key.startsWith(`${prefix}maintenance:`));
          const agent = await state.read((view) => view.agents.findAgent(namespaceId, agentId));
          assert.equal(agent?.activeRevisionId, revisionId);
          assert.equal(agent?.desiredRuntimeState, "running");
          assert.equal(release()?.metadata?.uid, releaseUid);
          assert.equal(materialUid(), seedUid);
          assertSeed();
          assert.equal(harness.releaseCreates(), 1);
          assert.equal(github.issuesOfTokens.length, mints + 1);
          // Rotation replaced only the credential. The saved and rendered grants stayed frozen.
          const after = await state.read((view) =>
            view.revisions.findRevision(namespaceId, agentId, revisionId),
          );
          assert.deepEqual(after?.credentialDeployment, deployment);
          assert.deepEqual(readConfig(), config);
        } finally {
          await worker.stop();
        }
        return;
      }
      const activate = sandbox.activateStagedHarness.bind(sandbox);
      const first = callbackGate<{ result: Promise<void> }>("first Worker Box release");
      const rejectMismatchedExpiry = async (
        attempt: () => Promise<void>,
        { data, payload, seed, git }: ReturnType<typeof assertSeed>,
        uid: string,
        issued: number,
      ) => {
        // Both deadlines are still ahead. The seed must match the exact Source expiry.
        git.expiresAt = receipt.providerExpiresAt;
        data["material.json"] = Buffer.from(JSON.stringify(seed)).toString("base64");
        try {
          await assert.rejects(
            attempt(),
            (error: unknown) =>
              error instanceof ResourceStateConflictError &&
              error.message === "The projected Box credential expiry differs from its Source.",
          );
          assert.equal(harness.releaseCreates(), 0);
          assert.equal(harness.hasObject("ConfigMap", releaseName), false);
          assert.equal(materialUid(), uid);
          assert.equal(github.issuesOfTokens.length, issued);
        } finally {
          data["material.json"] = payload;
        }
        assertSeed();
      };

      // Compute has checked ready. Exercise the real release with both clocks on the boundary.
      const exercise = async (context: Parameters<typeof activate>[0]) => {
        const uid = materialUid();
        assert.ok(uid);
        const original = assertSeed();
        assert.equal(harness.hasObject("ConfigMap", releaseName), false);
        assert.equal(harness.releaseCreates(), 0);
        const issued = github.issuesOfTokens.length;
        await clock.advance(deadline - 1 - clock.wallNow());
        t.mock.timers.enable({ apis: ["Date"], now: deadline - 1 });
        try {
          assert.equal(Date.now(), deadline - 1);
          assert.equal(clock.wallNow(), deadline - 1);
          assert.equal((await boxOwner.resolveCredential(source, t.signal)).version, repoVersion);
          if (scenario.firstRelease === "before") {
            await rejectMismatchedExpiry(() => activate(context), original, uid, issued);
            assert.equal(Date.now(), deadline - 1);
            await activate(context);
            assert.equal(harness.releaseCreates(), 1);
            assert.ok(release()?.metadata?.uid);
          }
          const previous = structuredClone(release());
          await clock.advance(1);
          t.mock.timers.tick(1);
          assert.equal(Date.now(), deadline);
          assert.equal(clock.wallNow(), deadline);
          assert.ok(github.authorize(`Bearer ${receipt.credential}`));
          await assert.rejects(
            boxOwner.resolveCredential(source, t.signal),
            /GitHub App Source credential has expired/,
          );
          const result = activate(context);
          const [outcome] = await Promise.allSettled([result]);
          // Count attempts even when CREATE throws or a later cleanup removes the object.
          assert.equal(
            harness.releaseCreates(),
            scenario.expectedCreates,
            "No Box release may be written at effective Git expiry",
          );
          assert.equal(harness.hasObject("ConfigMap", releaseName), scenario.expectedCreates === 1);
          assert.ok(isDeepStrictEqual(release(), previous), "Release changed at expiry");
          assert.equal(materialUid(), uid);
          assert.equal(github.issuesOfTokens.length, issued);
          if (scenario.firstRelease === "at") {
            assert.ok(
              outcome.status === "rejected" && outcome.reason instanceof ActivationPendingError,
            );
            assert.equal(outcome.reason.code, "CREDENTIAL_ACTIVATION_PENDING");
          } else {
            await result;
          }
          return { result };
        } finally {
          t.mock.timers.reset();
        }
      };
      const hook = t.mock.method(
        sandbox,
        "activateStagedHarness",
        (context: Parameters<typeof activate>[0]) => {
          assert.equal(
            scenario.firstRelease,
            "before",
            "A held revision may not be released on a later pass",
          );
          return activate(context);
        },
      );
      hook.mock.mockImplementationOnce(async (context) => {
        await first.run(async () => first.resolve(await exercise(context)));
        // Both observers see a failed check. Otherwise the Worker gets the original release outcome.
        return (await first.reached()).result;
      });
      try {
        await worker.start();
        await first.reached();
        if (scenario.firstRelease === "before") {
          await waitFor("the released two-Source revision to activate", async () => {
            const work = await state.read((view) =>
              view.operations.findWork(`agent_revision:${revisionId}:reconcile`),
            );
            if (work?.state === "failed_permanent") {
              assert.fail(`Box activation failed: ${work.reasonCode}`);
            }
            return work?.state === "succeeded" ? true : undefined;
          });
        }
      } finally {
        await worker.stop();
      }
      assert.equal(harness.releaseCreates(), scenario.expectedCreates);
      return;
    }

    // Verify the production renewalAuthorizer wired by installTokenServiceDriver fails closed
    // while Worker is offline on persisted Stop intent, persisted Source withdrawal, or IAM revocation.
    const boxProxy = active.boxed.selectedDriver("credential_proxy");
    const renewalAuthorizer = Reflect.get(boxProxy as object, "renewalAuthorizer") as
      | ((
          sourceRef: typeof repoBinding.sourceRef,
          agent: string,
          rev: string,
          signal: AbortSignal,
        ) => Promise<boolean>)
      | undefined;
    assert.ok(typeof renewalAuthorizer === "function");
    const assertRenewal = async (expected: boolean, reason?: string) => {
      const allowed = await renewalAuthorizer(repoBinding.sourceRef, agentId, revisionId, t.signal);
      assert.equal(allowed, expected, reason ?? "Unexpected Git renewal decision");
    };
    const markRevisionRunning = () =>
      pool.query(
        `UPDATE occ.agents
         SET active_revision_id = $1, desired_runtime_state = 'running'
       WHERE namespace_id = $2 AND id = $3`,
        [revisionId, namespaceId, agentId],
      );

    await markRevisionRunning();
    await assertRenewal(true, "Running revision, ready Source and IAM grant must allow renewal");

    // (a) Revoked IAM grant immediately blocks renewal while Worker is offline.
    const iamDriver = active.boxed.selectedDriver("iam");
    const originalAuthorizeDescriptor = Object.getOwnPropertyDescriptor(iamDriver, "authorize");
    const originalAuthorize = iamDriver.authorize.bind(iamDriver);
    Object.assign(iamDriver, {
      async authorize(input: Parameters<typeof originalAuthorize>[0]) {
        if (input.principalId === revision.servicePrincipalId) {
          return { driverId: iamDriver.id, allowed: false, reason: "revoked" };
        }
        return originalAuthorize(input);
      },
    });
    await assertRenewal(false, "Revoked IAM access must block renewal while Worker is offline");
    if (originalAuthorizeDescriptor) {
      Object.defineProperty(iamDriver, "authorize", originalAuthorizeDescriptor);
    } else {
      Reflect.deleteProperty(iamDriver, "authorize");
    }
    await assertRenewal(true);

    // (b) Persisted Agent Stop while Worker is offline immediately blocks renewal.
    const stopRes = await active.request("POST", `${base}/agents/${agentId}/stop`);
    assert.equal(stopRes.statusCode, 202, stopRes.body);
    await assertRenewal(false, "Persisted Agent Stop must block renewal while Worker is offline");

    // Restore running state so the append-only withdrawal check isolates Source withdrawal.
    await markRevisionRunning();
    await assertRenewal(true);

    // With the Worker offline, seed the Box target from the saved revision.
    const harness = await attachHarness();
    const { client: kube, labels } = await sandbox.stagedScope(namespaceId);
    const stockStaged = validateStockRevision(revision, active.boxConfig);
    await kube.create({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: harness.harnessName,
        namespace: k8sNamespace,
        labels: {
          ...labels,
          "openclaw.dev/agent": agentId,
          "openclaw.dev/revision": revisionId,
        },
      },
      data: { "workload.json": JSON.stringify({ stockStaged }) },
    });
    const rotatePath = `${base}/credential-sources/${sourceId}/rotate`;
    const readLatestMint = async () => {
      const receipt = await readReceipt();
      assert.ok(github.authorize(`Bearer ${receipt.credential}`));
      const latest = github.issuesOfTokens.at(-1);
      assert.equal(github.authenticationAttempts.at(-1)?.tokenIndex, latest?.index);
      return receipt;
    };
    const refreshName = `${harness.harnessName}-refresh`;
    const readRefresh = () => {
      const secret = harness.getObject("Secret", refreshName);
      assert.ok(secret?.metadata?.resourceVersion && "data" in secret);
      const payload = asRecord(secret.data)?.["tokens.json"];
      assert.ok(typeof payload === "string" && payload);
      return { payload, resourceVersion: secret.metadata.resourceVersion };
    };

    // Kubernetes also creates this ConfigMap. The Box selector must exclude it.
    await kube.create({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "kube-root-ca.crt", namespace: k8sNamespace },
      data: { "ca.crt": tls.ca.toString("utf8") },
    });

    // The same Source and namespace do not authorize another revision or an
    // unattributed recipient. Restore the original target for the positive rotation.
    const target = harness.getObject("ConfigMap", harness.harnessName);
    assert.ok(target?.metadata?.labels);
    const recipientLabels = target.metadata.labels;
    assert.equal(recipientLabels["openclaw.dev/agent"], agentId);
    assert.equal(recipientLabels["openclaw.dev/revision"], revisionId);
    assert.equal(harness.hasObject("Secret", refreshName), false);
    const otherId = (id: string) => id.slice(0, -1) + (id.endsWith("0") ? "1" : "0");
    for (const [label, value] of [
      ["openclaw.dev/agent", otherId(agentId)],
      ["openclaw.dev/revision", otherId(revisionId)],
      ["openclaw.dev/agent", undefined],
      ["openclaw.dev/revision", undefined],
    ] as const) {
      const original = recipientLabels[label];
      assert.ok(original);
      try {
        if (value === undefined) {
          delete recipientLabels[label];
        } else {
          recipientLabels[label] = value;
        }
        const prior = github.issuesOfTokens.length;
        const refusedTarget = await active.request("POST", rotatePath);
        assert.equal(refusedTarget.statusCode, 503);
        assert.equal(refusedTarget.json().error.code, "DEPENDENCY_UNAVAILABLE");
        assert.equal(github.issuesOfTokens.length, prior + 1);
        assert.equal((await readLatestMint()).deliveryPending, true);
        assert.equal(harness.hasObject("Secret", refreshName), false);
      } finally {
        recipientLabels[label] = original;
      }
    }

    // Restart the API without the Worker and lower the Installation ceiling to read.
    // Both the expanded and unchanged registries allow minting the saved token.
    // Neither permits delivery to this revision's write routes under the new ceiling.
    for (const allowed of [{ ...permissions, workflows: "write" }, permissions]) {
      await writeRegistry(allowed);
      const restricted = await makeBoxRuntime(agentGrant, "read");
      const retained = await attachHarness(restricted.runtime, harness.retainedObjects);
      const prior = github.issuesOfTokens.length;
      const refusedWrite = await restricted.request("POST", rotatePath);
      assert.equal(refusedWrite.statusCode, 503, refusedWrite.body);
      assert.equal(github.issuesOfTokens.length, prior + 1);
      assert.equal((await readLatestMint()).deliveryPending, true);
      assert.equal(retained.hasObject("Secret", refreshName), false);
    }

    // A failed rotation is retried against the restored recipient without another mint.
    const readRefreshSecretToken = () => {
      const projection = asRecord(
        JSON.parse(Buffer.from(readRefresh().payload, "base64").toString("utf8")),
      );
      return asRecord(asRecord(projection?.tokens)?.[sourceId]);
    };
    const awaitingRetry = await readReceipt();
    const beforeRetry = github.issuesOfTokens.length;

    // Check the saved deadline on either side of each boundary with both clocks in sync.
    const now = Date.now();
    await clock.advance(now - clock.wallNow());
    t.mock.timers.enable({ apis: ["Date"], now });
    try {
      const advance = async (ms: number) => {
        await clock.advance(ms);
        t.mock.timers.tick(ms);
      };
      const renewAtBoundary = async (lead: number, nextLifetime: number) => {
        const previous = await readReceipt();
        const before = github.issuesOfTokens.length;
        await advance(Date.parse(previous.expiresAt) - Date.now() - lead - 1);
        await boxOwner.maintainGitSources(100);
        assert.equal(github.issuesOfTokens.length, before);
        tokenLifetimeMs = nextLifetime;
        await advance(1);
        await boxOwner.maintainGitSources(100);
        assert.equal(github.issuesOfTokens.length, before + 1);
        const next = await readLatestMint();
        assert.notEqual(next.version, previous.version);
        assert.equal(next.deliveryPending, undefined);
        assert.equal(readRefreshSecretToken()?.version, next.version);
        assert.equal(Date.parse(next.expiresAt) - Date.now(), nextLifetime - 60_000);
      };
      // Project the API Secret through a Kubernetes-style ..data swap. When a
      // prior payload is available, observe immediate correction and stale replay.
      // Use a separate daemon clock so the Source and provider clocks never move backwards.
      const checkProjection = async (
        seed: Awaited<ReturnType<typeof readReceipt>>,
        lead: number,
        replacement: Awaited<ReturnType<typeof readReceipt>>,
        priorPayload?: string,
      ) => {
        const dir = await temporaryDirectory(t, "occ-box-projection-");
        const expiry = Date.parse(seed.expiresAt);
        const visibleAt = expiry - lead + (priorPayload ? 0 : 60_000);
        const observations = priorPayload
          ? [visibleAt - 1, visibleAt, visibleAt + 1]
          : [expiry - 60_001, expiry - 60_000, expiry - 30_000, expiry, expiry + 15_000];
        let observedAt = observations[0]!;
        const initial = {
          value: seed.credential,
          version: seed.version,
          expiresAt: seed.expiresAt,
        };
        const daemon = await startStockCredsd({
          socketPath: await credsdSocketPath(t),
          refreshPath: join(dir, "tokens.json"),
          now: () => observedAt,
          credentials: [
            { sourceId, initial, credential: "github_git", format: "github_basic" },
            { sourceId, initial, credential: "github_api", format: "bearer" },
          ],
        });
        const rpc = credsdClient(daemon.socketPath);
        try {
          await mkdir(join(dir, "old"));
          await mkdir(join(dir, "new"));
          if (priorPayload) {
            await writeFile(join(dir, "old/tokens.json"), Buffer.from(priorPayload, "base64"));
          }
          await symlink("old", join(dir, "..data"));
          await symlink("..data/tokens.json", join(dir, "tokens.json"));
          await writeFile(
            join(dir, "new/tokens.json"),
            Buffer.from(readRefresh().payload, "base64"),
          );
          await symlink("new", join(dir, "..next"));
          for (observedAt of observations) {
            if (observedAt === visibleAt) {
              await rename(join(dir, "..next"), join(dir, "..data"));
            }
            const expected = observedAt < visibleAt ? seed : replacement;
            for (const credential of ["github_git", "github_api"]) {
              const reply = await rpc({ method: "credential/get", params: { credential } });
              if (observedAt < Date.parse(expected.expiresAt)) {
                const leaseEnd = Math.min(observedAt + 30_000, Date.parse(expected.expiresAt));
                assert.equal(asRecord(reply.result)?.expires_at, new Date(leaseEnd).toISOString());
                const material = asRecord(asRecord(reply.result)?.material);
                const prefix = credential === "github_git" ? "x-access-token:" : "";
                assert.ok(
                  material?.token === prefix + expected.credential,
                  "Expected usable token",
                );
              } else {
                assert.equal(asRecord(asRecord(reply.error)?.data)?.code, "REAUTH_REQUIRED");
                assert.ok(reply.result === undefined, "Refusal must not include material");
              }
            }
          }
          if (priorPayload) {
            // A stale projection cannot revive the earlier version after correction.
            await symlink("old", join(dir, "..next"));
            await rename(join(dir, "..next"), join(dir, "..data"));
            for (const credential of ["github_git", "github_api"]) {
              const reply = await rpc({ method: "credential/get", params: { credential } });
              assert.equal(asRecord(asRecord(reply.error)?.data)?.code, "REAUTH_REQUIRED");
              assert.ok(reply.result === undefined, "Refusal must not include material");
            }
          }
        } finally {
          daemon.close();
        }
      };
      // At 90 seconds, give a recovered recipient its committed version even when
      // the issuer cannot mint a usable token. Acknowledgment enables early renewal.
      await advance(Date.parse(awaitingRetry.expiresAt) - Date.now() - 90_000);
      tokenLifetimeMs = 119_999;
      const requestsBeforeRetry = github.trace.length;
      await boxOwner.maintainGitSources(100);
      const delivered = await readReceipt();
      assert.equal(github.trace.length, requestsBeforeRetry);
      assert.equal(github.issuesOfTokens.length, beforeRetry);
      assert.equal(delivered.version, awaitingRetry.version);
      assert.equal(delivered.deliveryPending, undefined);
      assert.equal(delivered.renewalLeadMs, 120_000);
      assert.equal(readRefreshSecretToken()?.version, awaitingRetry.version);
      tokenLifetimeMs = 3_600_000;
      await boxOwner.maintainGitSources(100);
      const retried = await readLatestMint();
      assert.equal(github.issuesOfTokens.length, beforeRetry + 1);
      assert.equal(readRefreshSecretToken()?.version, retried.version);

      const revocations = () =>
        github.trace.filter(
          ({ method, target }) => method === "DELETE" && target === "/installation/token",
        );
      const rotateWithLifetime = async (lifetimeMs: number) => {
        tokenLifetimeMs = lifetimeMs;
        const rotation = await active.request("POST", rotatePath);
        assert.equal(rotation.statusCode, 200, rotation.body);
        return readLatestMint();
      };
      const maintainWithReissuedToken = async (token: string) => {
        repeatedToken = token;
        try {
          return await boxOwner.maintainGitSources(100);
        } finally {
          repeatedToken = undefined;
        }
      };
      const reissueEarlier = async (lateByMs: number, earlierLifetimeMs = 240_000) => {
        // The Pod has read A. A forced rotation delivers B to the API, but the Pod
        // can still hold A until its projected Secret catches up.
        const earlier = await rotateWithLifetime(earlierLifetimeMs);
        const stillProjected = readRefreshSecretToken();
        assert.ok(stillProjected?.value === earlier.credential);
        assert.equal(stillProjected.version, earlier.version);
        const seed = await rotateWithLifetime(300_000);
        assert.ok(Date.parse(seed.expiresAt) < Date.parse(retried.expiresAt));
        assert.equal(seed.renewalLeadMs, 120_000);
        assert.notEqual(seed.version, earlier.version);
        assert.equal(seed.deliveryPending, undefined);
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        const originalRefresh = readRefresh();
        const beforeEarly = github.issuesOfTokens.length;
        await advance(Date.parse(seed.expiresAt) - Date.now() - 120_001);
        const beforeRevoke = revocations().length;
        await boxOwner.maintainGitSources(100);
        assert.equal(github.issuesOfTokens.length, beforeEarly);
        await advance(1 + lateByMs);
        // GitHub returns A with its original expiry, at or below the acceptance floor.
        // Revoking the returned bearer would break the Pod's still-valid copy.
        tokenLifetimeMs = Date.parse(earlier.providerExpiresAt) - Date.now();
        assert.equal(tokenLifetimeMs, earlierLifetimeMs - 120_000 - lateByMs);
        assert.ok(github.authorize(`Bearer ${stillProjected.value}`));
        await maintainWithReissuedToken(earlier.credential);
        assert.equal(github.issuesOfTokens.length, beforeEarly + 1);
        const deferred = await readReceipt();
        assert.equal(deferred.version, seed.version);
        assert.equal(deferred.renewalLeadMs, 45_000);
        assert.equal(deferred.expiresAt, seed.expiresAt);
        assert.equal(readRefresh().resourceVersion, originalRefresh.resourceVersion);
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        assert.ok(github.authorize(`Bearer ${stillProjected.value}`));
        assert.equal(revocations().length, beforeRevoke);
        assert.ok(github.authorize(`Bearer ${deferred.credential}`));
        if (Date.parse(earlier.expiresAt) > Date.parse(seed.expiresAt)) {
          // At the ordinary retry A still outlives B, but is still too short to admit.
          await advance(Date.parse(seed.expiresAt) - Date.now() - 45_000);
          tokenLifetimeMs = Date.parse(earlier.providerExpiresAt) - Date.now();
          assert.equal(tokenLifetimeMs, 110_000);
          await maintainWithReissuedToken(earlier.credential);
          assert.equal(github.issuesOfTokens.length, beforeEarly + 2);
          const fallback = await readReceipt();
          assert.equal(fallback.version, deferred.version);
          assert.equal(fallback.expiresAt, deferred.expiresAt);
          assert.equal(fallback.renewalLeadMs, 45_000);
          assert.ok(fallback.credential === deferred.credential);
          assert.equal(readRefresh().resourceVersion, originalRefresh.resourceVersion);
          assert.equal(revocations().length, beforeRevoke);
          assert.ok(github.authorize(`Bearer ${stillProjected.value}`));
          assert.ok(github.authorize(`Bearer ${deferred.credential}`));
          tokenLifetimeMs = 120_000;
          await boxOwner.maintainGitSources(100);
          const replacement = await readLatestMint();
          assert.notEqual(replacement.version, seed.version);
          assert.equal(readRefreshSecretToken()?.version, replacement.version);
        } else {
          await renewAtBoundary(45_000, 120_000);
        }
        return deferred;
      };
      await reissueEarlier(0);
      await reissueEarlier(1);
      // A can outlive B and still have too little time left to accept as a new mint.
      const deferred = await reissueEarlier(70_000, 305_000);
      await checkProjection(deferred, 45_000, await readReceipt());
      await renewAtBoundary(45_000, 180_000); // Minimum token, then 120 s usable.
      await renewAtBoundary(60_000, 300_000); // Half the usable lifetime.
      const longSeed = await readReceipt();
      await renewAtBoundary(120_000, 3_600_000); // A long replacement still gets the full lead.
      await checkProjection(longSeed, 120_000, await readReceipt());

      // An older writer can drop the private field. Keep the old deadline for that version.
      await store.update(
        storage,
        JSON.stringify({ ...(await readReceipt()), renewalLeadMs: undefined }),
      );
      await renewAtBoundary(45_000, 3_600_000);

      // One millisecond past the midpoint, unchanged B has just missed the mint floor.
      // Keep the exact version and its projection. Resume at the ordinary deadline.
      const unchanged = await rotateWithLifetime(180_000);
      assert.equal(unchanged.renewalLeadMs, 60_000);
      const unchangedRefresh = readRefresh();
      const previousRevocations = revocations().length;
      const previousMints = github.issuesOfTokens.length;
      await advance(60_001);
      tokenLifetimeMs = 119_999;
      await maintainWithReissuedToken(unchanged.credential);
      assert.equal(github.issuesOfTokens.length, previousMints + 1);
      assert.equal(revocations().length, previousRevocations);
      const retained = await readReceipt();
      assert.equal(retained.version, unchanged.version);
      assert.equal(retained.expiresAt, unchanged.expiresAt);
      assert.equal(retained.renewalLeadMs, 45_000);
      assert.ok(retained.credential === unchanged.credential);
      assert.equal(readRefresh().resourceVersion, unchangedRefresh.resourceVersion);
      assert.ok(github.authorize(`Bearer ${unchanged.credential}`));
      await renewAtBoundary(45_000, 3_600_000);

      // GitHub can return the same bearer with an earlier expiry. Block delivery once so
      // custody must retain the new deadline and retry that exact version without minting.
      const current = await readReceipt();
      await advance(Date.parse(current.expiresAt) - Date.now() - 120_000);
      const priorMints = github.issuesOfTokens.length;
      const priorRevocations = revocations().length;
      const priorRefresh = readRefresh();
      tokenLifetimeMs = 119_999;
      recipientLabels["openclaw.dev/revision"] = otherId(revisionId);
      try {
        assert.equal((await maintainWithReissuedToken(current.credential)).deliveryFailed, true);
      } finally {
        recipientLabels["openclaw.dev/revision"] = revisionId;
        tokenLifetimeMs = 3_600_000;
      }
      const shortened = await readReceipt();
      assert.ok(shortened.credential === current.credential);
      assert.notEqual(shortened.version, current.version);
      assert.equal(shortened.providerExpiresAt, new Date(Date.now() + 119_999).toISOString());
      assert.equal(shortened.expiresAt, new Date(Date.now() + 59_999).toISOString());
      assert.equal(shortened.deliveryPending, true);
      assert.equal(readRefresh().resourceVersion, priorRefresh.resourceVersion);
      await boxOwner.maintainGitSources(100);
      const redelivered = await readReceipt();
      assert.equal(github.issuesOfTokens.length, priorMints + 1);
      assert.equal(revocations().length, priorRevocations);
      assert.equal(redelivered.version, shortened.version);
      assert.equal(redelivered.deliveryPending, undefined);
      const projectedToken = readRefreshSecretToken();
      assert.equal(projectedToken?.version, shortened.version);
      assert.equal(projectedToken?.expiresAt, shortened.expiresAt);
      assert.ok(projectedToken?.value === current.credential);
      await checkProjection(current, 120_000, shortened);
      await advance(59_998);
      assert.equal((await boxOwner.resolveCredential(source, t.signal)).version, shortened.version);
      await advance(1);
      assert.ok(github.authorize(`Bearer ${current.credential}`));
      await assert.rejects(
        boxOwner.resolveCredential(source, t.signal),
        /GitHub App Source credential has expired/,
      );

      // Reissue the current bearer with +1, 0 or -1,000 ms left after skew.
      // Local refusal and projected invalidation must hold even if GitHub
      // cannot revoke the original grant or mint a replacement.
      for (const usableMs of [1, 0, -1_000]) {
        const seed = await rotateWithLifetime(300_000);
        const seedIndex = github.authenticationAttempts.at(-1)?.tokenIndex;
        assert.ok(seedIndex);
        const original = readRefresh();
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        const legacy = usableMs < 0;
        if (legacy) {
          // The old writer persisted no lead. Exercise that receipt through the same scan.
          await store.update(storage, JSON.stringify({ ...seed, renewalLeadMs: undefined }));
          assert.equal((await readReceipt()).renewalLeadMs, undefined);
        }
        const lead = legacy ? 45_000 : 120_000;
        await advance(Date.parse(seed.expiresAt) - Date.now() - lead);
        const observedAt = Date.now();
        if (usableMs === 0) {
          // The same expiry on a different bearer is a rejected mint. It must
          // revoke only that candidate and leave the still-usable seed intact.
          tokenLifetimeMs = 60_000;
          const before = github.issuesOfTokens.length;
          const priorDeletes = revocations().length;
          await boxOwner.maintainGitSources(100);
          assert.equal(github.issuesOfTokens.length, before + 1);
          const candidate = github.issuesOfTokens.at(-1);
          assert.ok(candidate && candidate.index !== seedIndex);
          assert.deepEqual(
            revocations()
              .slice(priorDeletes)
              .map(({ tokenIndex }) => tokenIndex),
            [candidate.index],
          );
          assert.equal((await readReceipt()).version, seed.version);
          assert.equal(readRefresh().resourceVersion, original.resourceVersion);
          assert.ok(github.authorize(`Bearer ${seed.credential}`));
        }
        const mints = github.issuesOfTokens.length;
        const deletes = revocations().length;
        assert.equal((await boxOwner.resolveCredential(source, t.signal)).version, seed.version);
        tokenLifetimeMs = 60_000 + usableMs;
        if (legacy) {
          recipientLabels["openclaw.dev/revision"] = otherId(revisionId);
          github.setRevokeStatus(503);
        }
        try {
          await maintainWithReissuedToken(seed.credential);
        } finally {
          recipientLabels["openclaw.dev/revision"] = revisionId;
          github.setRevokeStatus(204);
          tokenLifetimeMs = 3_600_000;
        }
        const corrected = await readReceipt();
        assert.equal(github.issuesOfTokens.length, mints + 1);
        if (usableMs <= 0) {
          // A reader behind the issuer must never reopen an already terminal grant.
          const readerNow = Date.now();
          t.mock.timers.setTime(observedAt - 2_000);
          try {
            await assert.rejects(
              boxOwner.resolveCredential(source, t.signal),
              /GitHub App Source credential has expired/,
            );
          } finally {
            t.mock.timers.setTime(readerNow);
          }
        }
        assert.equal(
          corrected.expiresAt,
          new Date(usableMs > 0 ? observedAt + usableMs : 0).toISOString(),
        );
        assert.equal(
          corrected.providerExpiresAt,
          new Date(observedAt + 60_000 + usableMs).toISOString(),
        );
        assert.notEqual(corrected.version, seed.version);
        assert.deepEqual(
          revocations()
            .slice(deletes)
            .map(({ tokenIndex }) => tokenIndex),
          usableMs > 0 ? [] : [seedIndex],
        );
        // Zero received DELETE 204, while the negative case received DELETE 503.
        assert.equal(github.authorize(`Bearer ${seed.credential}`), usableMs !== 0);
        const oldProjection = await boxOwner.verifySourceProjection(
          source,
          { version: seed.version, credential: seed.credential },
          t.signal,
        );
        assert.ok("version" in oldProjection && oldProjection.version === "changed");
        if (usableMs > 0) {
          const usable = await boxOwner.resolveCredential(source, t.signal);
          assert.equal(usable.version, corrected.version);
          assert.equal(usable.expiresAt, corrected.expiresAt);
          assert.ok(usable.credential === seed.credential);
          await advance(1);
        }
        await assert.rejects(
          boxOwner.resolveCredential(source, t.signal),
          /GitHub App Source credential has expired/,
        );
        if (legacy) {
          assert.equal(corrected.deliveryPending, true);
          assert.equal(readRefresh().resourceVersion, original.resourceVersion);
          // Restoring the recipient must invalidate the stale deadline even if
          // GitHub cannot supply another grant on this pass.
          const requests = github.trace.length;
          github.setIssueStatus(503);
          try {
            await boxOwner.maintainGitSources(100);
          } finally {
            github.setIssueStatus(201);
          }
          assert.equal(github.trace.length, requests);
          await assert.rejects(
            boxOwner.resolveCredential(source, t.signal),
            /GitHub App Source credential has expired/,
          );
        }
        const acknowledged = await readReceipt();
        assert.equal(acknowledged.version, corrected.version);
        assert.equal(acknowledged.deliveryPending, undefined);
        const projected = readRefreshSecretToken();
        assert.equal(projected?.version, corrected.version);
        assert.equal(projected?.expiresAt, corrected.expiresAt);
        assert.ok(typeof projected?.value === "string" && projected.value.length > 0);
        const checked = await boxOwner.verifySourceProjection(
          source,
          { version: corrected.version, credential: projected.value },
          t.signal,
        );
        assert.deepEqual(checked, { version: "current", expiresAt: corrected.expiresAt });
        if (usableMs <= 0) {
          const readerNow = Date.now();
          t.mock.timers.setTime(observedAt - 2_000);
          try {
            assert.deepEqual(
              await boxOwner.verifySourceProjection(
                source,
                { version: corrected.version, credential: projected.value },
                t.signal,
              ),
              checked,
            );
          } finally {
            t.mock.timers.setTime(readerNow);
          }
        }
        if (usableMs > 0) {
          assert.ok(projected.value === seed.credential);
        } else {
          assert.ok(projected.value !== seed.credential);
        }
        await checkProjection(seed, lead, corrected, original.payload);
        // A new mint restores both custody and the API projection.
        await boxOwner.maintainGitSources(100);
        const recovered = await readLatestMint();
        assert.equal(github.issuesOfTokens.length, mints + 2);
        assert.ok(recovered.credential !== seed.credential);
        assert.equal(readRefreshSecretToken()?.version, recovered.version);
        assert.equal(
          (await boxOwner.resolveCredential(source, t.signal)).version,
          recovered.version,
        );
      }

      const expiredLocally = () =>
        assert.rejects(
          boxOwner.resolveCredential(source, t.signal),
          /GitHub App Source credential has expired/,
        );
      const assertRetiredProjection = (
        receipt: Awaited<ReturnType<typeof readReceipt>>,
        oldBearer: string,
      ) => {
        const projected = readRefreshSecretToken();
        assert.equal(projected?.version, receipt.version);
        assert.equal(projected?.expiresAt, receipt.expiresAt);
        assert.ok(
          typeof projected?.value === "string" &&
            projected.value.length > 0 &&
            projected.value !== oldBearer,
        );
      };
      const seedGrant = async (due = true) => {
        const seed = await rotateWithLifetime(300_000);
        const index = github.authenticationAttempts.at(-1)?.tokenIndex;
        assert.ok(index);
        if (due) {
          await advance(Date.parse(seed.expiresAt) - Date.now() - 120_000);
        }
        return { seed, index, oldProjection: readRefresh().resourceVersion };
      };

      // A completed provider answer can shrink custody even if maintenance
      // runs out of time before the private write. Cover both sides of the
      // mint floor and the zero-usable-time retirement path.
      for (const usableMs of [0, 1, 40_000, 75_000]) {
        const { seed, index, oldProjection } = await seedGrant();
        const deadline = new AbortController();
        const timeout = AbortSignal.timeout.bind(AbortSignal);
        const budget = t.mock.method(AbortSignal, "timeout", (ms: number) =>
          ms === 30_000 && !deadline.signal.aborted ? deadline.signal : timeout(ms),
        );
        const deletes = revocations().length;
        const observedAt = Date.now();
        tokenLifetimeMs = 60_000 + usableMs;
        abortAfterResponse = deadline;
        try {
          await maintainWithReissuedToken(seed.credential);
        } finally {
          budget.mock.restore();
          abortAfterResponse = undefined;
          tokenLifetimeMs = 3_600_000;
        }
        assert.ok(deadline.signal.aborted);
        const corrected = await readReceipt();
        assert.notEqual(corrected.version, seed.version);
        assert.equal(
          corrected.expiresAt,
          new Date(usableMs > 0 ? observedAt + usableMs : 0).toISOString(),
        );
        assert.equal(
          corrected.providerExpiresAt,
          new Date(observedAt + 60_000 + usableMs).toISOString(),
        );
        assert.equal(corrected.deliveryPending, true);
        assert.equal(readRefresh().resourceVersion, oldProjection);
        assert.deepEqual(
          revocations()
            .slice(deletes)
            .map(({ tokenIndex }) => tokenIndex),
          usableMs === 0 ? [index] : [],
        );
        // Retry a still-live correction inside the 45-second window even if minting is down.
        if (usableMs === 40_000) {
          await advance(5_000);
          github.setIssueStatus(503);
          try {
            const attempts = github.trace.length;
            await boxOwner.maintainGitSources(100);
            assert.equal(github.trace.length, attempts);
            assert.equal((await readReceipt()).deliveryPending, undefined);
            assert.equal(readRefreshSecretToken()?.version, corrected.version);
            assert.equal(readRefreshSecretToken()?.expiresAt, corrected.expiresAt);
            assert.ok(readRefreshSecretToken()?.value === seed.credential);
          } finally {
            github.setIssueStatus(201);
          }
          await advance(35_000);
          await expiredLocally();
          continue;
        }
        if (usableMs > 0) {
          await advance(usableMs - 1);
          assert.equal(
            (await boxOwner.resolveCredential(source, t.signal)).version,
            corrected.version,
          );
          await advance(1);
        }
        await expiredLocally();
        // An outage must not resurrect the old deadline or prevent delivery
        // of the already committed retirement after cancellation.
        github.setIssueStatus(503);
        try {
          await boxOwner.maintainGitSources(100);
        } finally {
          github.setIssueStatus(201);
        }
        const delivered = await readReceipt();
        assert.equal(delivered.version, corrected.version);
        assert.equal(delivered.deliveryPending, undefined);
        assertRetiredProjection(corrected, seed.credential);
        await expiredLocally();
      }

      const refuseReissuedRotation = async (credential: string) => {
        repeatedToken = credential;
        try {
          const refused = await active.request("POST", rotatePath);
          assert.equal(refused.statusCode, 500, refused.body);
          assert.equal(refused.json().error.code, "INTERNAL_ERROR");
        } finally {
          repeatedToken = undefined;
        }
      };

      // Explicit rotation accepts a different bearer at the 60-second usable floor,
      // even before renewal is due. A shorter reissue of that bearer is a correction.
      {
        const previous = await rotateWithLifetime(300_000);
        const deletes = revocations().length;
        const seed = await rotateWithLifetime(120_000);
        assert.ok(seed.credential !== previous.credential);
        assert.equal(Date.parse(seed.expiresAt), Date.now() + 60_000);
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        tokenLifetimeMs = 90_000;
        // The previous bearer may still be mounted. A short reissue cannot replace
        // current custody and must not revoke that older, still-usable grant.
        await refuseReissuedRotation(previous.credential);
        assert.equal((await readReceipt()).version, seed.version);
        assert.equal(readRefreshSecretToken()?.version, seed.version);
        await refuseReissuedRotation(seed.credential);
        const corrected = await readReceipt();
        assert.notEqual(corrected.version, seed.version);
        assert.ok(corrected.credential === seed.credential);
        assert.equal(Date.parse(corrected.expiresAt), Date.now() + 30_000);
        assert.equal(Date.parse(corrected.providerExpiresAt), Date.now() + 90_000);
        assert.equal(corrected.deliveryPending, undefined);
        const projected = readRefreshSecretToken();
        assert.equal(projected?.version, corrected.version);
        assert.equal(projected?.expiresAt, corrected.expiresAt);
        assert.ok(projected?.value === seed.credential);
        assert.equal(revocations().length, deletes);
        assert.ok(github.authorize(`Bearer ${previous.credential}`));
        await advance(29_999);
        assert.equal(
          (await boxOwner.resolveCredential(source, t.signal)).version,
          corrected.version,
        );
        await advance(1);
        await expiredLocally();
      }

      // Returning an existing bearer for a different repository invalidates
      // the original grant locally, even if GitHub refuses the DELETE.
      for (const { status, forced } of [
        { status: 204, forced: false },
        { status: 503, forced: false },
        { status: 503, forced: true },
      ]) {
        const { seed, index, oldProjection } = await seedGrant(!forced);
        const deletes = revocations().length;
        tokenLifetimeMs = 120_000;
        wrongRepository = true;
        let versionAtRevocation: string | undefined;
        github.setRevokeStatus(status);
        try {
          if (status === 204) {
            // The same malformed scope on a different bearer affects only that candidate.
            await boxOwner.maintainGitSources(100);
            const candidate = github.issuesOfTokens.at(-1);
            assert.ok(candidate && candidate.index !== index);
            assert.equal(revocations().at(-1)?.tokenIndex, candidate.index);
            assert.equal((await readReceipt()).version, seed.version);
            assert.equal(readRefresh().resourceVersion, oldProjection);
            assert.equal(
              (await boxOwner.resolveCredential(source, t.signal)).version,
              seed.version,
            );
          }
          // Read custody on DELETE arrival, including when the provider will refuse it.
          onRevokeRequest = async () => {
            const current = await readReceipt();
            if (Date.parse(current.expiresAt) === 0) {
              versionAtRevocation = current.version;
            }
          };
          if (forced) {
            await refuseReissuedRotation(seed.credential);
          } else {
            const result = await maintainWithReissuedToken(seed.credential);
            assert.equal(result.failed, true);
          }
        } finally {
          github.setRevokeStatus(204);
          onRevokeRequest = undefined;
          wrongRepository = false;
          tokenLifetimeMs = 3_600_000;
        }
        const retired = await readReceipt();
        assert.notEqual(retired.version, seed.version);
        assert.ok(Date.parse(retired.expiresAt) <= Date.now());
        // The invalid scope cannot shorten the original provider retirement obligation.
        assert.ok(Date.parse(retired.providerExpiresAt) >= Date.parse(seed.providerExpiresAt));
        assert.equal(revocations().length, deletes + (status === 204 ? 2 : 1));
        assert.equal(revocations().at(-1)?.tokenIndex, index);
        assert.equal(github.authorize(`Bearer ${seed.credential}`), status === 503);
        assert.equal(versionAtRevocation, retired.version);
        await expiredLocally();
        assertRetiredProjection(retired, seed.credential);
        if (forced) {
          // A healthy issuer cannot overwrite the only record of an unretired grant.
          const issued = github.issuesOfTokens.length;
          github.setRevokeStatus(503);
          try {
            const blocked = await active.request("POST", rotatePath);
            assert.equal(blocked.statusCode, 409, blocked.body);
            assert.equal(blocked.json().error.code, "RESOURCE_CONFLICT");
            assert.equal((await boxOwner.maintainGitSources(100)).failed, true);
            assert.equal(github.issuesOfTokens.length, issued);
            assert.equal(revocations().length, deletes + 3);
            assert.equal((await readReceipt()).version, retired.version);
            await expiredLocally();
            assertRetiredProjection(retired, seed.credential);
          } finally {
            github.setRevokeStatus(204);
          }
        }
      }

      // One broken recipient must not indefinitely block the next provider
      // mint. Repair must deliver the latest version, never the stale one.
      const { seed, oldProjection } = await seedGrant();
      recipientLabels["openclaw.dev/revision"] = otherId(revisionId);
      try {
        tokenLifetimeMs = 60_000;
        await maintainWithReissuedToken(seed.credential);
        const expired = await readReceipt();
        assert.equal(expired.deliveryPending, true);
        assert.notEqual(expired.version, seed.version);
        assert.equal(readRefresh().resourceVersion, oldProjection);
        await expiredLocally();
        const issued = github.issuesOfTokens.length;
        tokenLifetimeMs = 3_600_000;
        for (let scan = 0; scan < 2 && github.issuesOfTokens.length === issued; scan++) {
          await advance(5_000);
          await boxOwner.maintainGitSources(100);
        }
        assert.equal(github.issuesOfTokens.length, issued + 1);
        const fresh = await readLatestMint();
        assert.notEqual(fresh.version, expired.version);
        assert.ok(fresh.credential !== seed.credential);
        assert.equal(fresh.deliveryPending, true);
        assert.equal(readRefresh().resourceVersion, oldProjection);
      } finally {
        recipientLabels["openclaw.dev/revision"] = revisionId;
        tokenLifetimeMs = 3_600_000;
      }
      const waiting = await readReceipt();
      const issued = github.issuesOfTokens.length;
      await boxOwner.maintainGitSources(100);
      assert.equal(github.issuesOfTokens.length, issued);
      assert.equal((await readReceipt()).deliveryPending, undefined);
      const repaired = readRefreshSecretToken();
      assert.equal(repaired?.version, waiting.version);
      assert.ok(repaired?.value === waiting.credential);

      // Use unreferenced Sources so deletion exercises the owner without disturbing
      // the running Agent. A confirmed revoke must survive the delivery ACK, while
      // an initial failure cannot make a subsequent 401 count as confirmation.
      for (const { status, retry } of [
        { status: 204 },
        { status: 503 },
        { status: 503, retry: "revoke" },
        { status: 503, retry: "expiry" },
      ]) {
        tokenLifetimeMs = 300_000;
        const enrolled = await active.request("POST", `${base}/credential-sources`, {
          name: `Retirement after revoke ${status} ${retry ?? "delete"}`,
          type: "github-app-installation",
          clientId,
          repositoryRefs: ["app"],
        });
        assert.equal(enrolled.statusCode, 201, enrolled.body);
        const id: string = enrolled.json().data.id;
        assert.notEqual(id, sourceId);
        const seed = await readReceipt(id);
        const index = github.issuesOfTokens.at(-1)?.index;
        assert.ok(index);
        await advance(Date.parse(seed.expiresAt) - Date.now() - 120_000);
        const before = revocations().length;
        wrongRepository = true;
        github.setRevokeStatus(status);
        try {
          const result = await maintainWithReissuedToken(seed.credential);
          assert.equal(result.failed, true);
          const retired = await readReceipt(id);
          assert.notEqual(retired.version, seed.version);
          assert.ok(Date.parse(retired.expiresAt) <= Date.now());
          assert.ok(Date.parse(retired.providerExpiresAt) > Date.now());
          assert.equal(retired.deliveryPending, undefined);
          assert.equal(revocations().length, before + 1);
          assert.equal(revocations().at(-1)?.tokenIndex, index);
          assert.equal(github.authorize(`Bearer ${seed.credential}`), status === 503);

          wrongRepository = false;
          if (retry) {
            // Neither maintenance nor a signed-in rotation may overwrite the
            // only retirement record just because GitHub will issue another token.
            const path = `${base}/credential-sources/${id}`;
            const rotate = () => active.request("POST", `${path}/rotate`);
            const issued = github.issuesOfTokens.length;
            const blocked = await boxOwner.maintainGitSources(100);
            assert.equal(blocked.failed, true);
            assert.equal(github.issuesOfTokens.length, issued);
            github.setRevokeStatus(401);
            const horizon = Date.parse(retired.providerExpiresAt) + 60_000;
            if (retry === "expiry") {
              await advance(horizon - Date.now() - 1);
            }
            const denied = await rotate();
            assert.equal(denied.statusCode, 409, denied.body);
            assert.equal((await readReceipt(id)).version, retired.version);
            assert.equal(github.issuesOfTokens.length, issued);
            if (retry === "expiry") {
              await advance(1);
            } else {
              // A failed mint after confirmed retirement must not need a second DELETE.
              github.setRevokeStatus(204);
              github.setIssueStatus(503);
              const failedMint = await rotate();
              assert.equal(failedMint.statusCode, 500, failedMint.body);
              assert.equal(failedMint.json().error.code, "INTERNAL_ERROR");
              assert.equal(github.authorize(`Bearer ${seed.credential}`), false);
              github.setIssueStatus(201);
              github.setRevokeStatus(401);
            }
            // A later response naming the same bytes starts a new retirement
            // obligation, even after an earlier DELETE or expiry plus skew.
            tokenLifetimeMs = 90_000;
            github.setRevokeStatus(503);
            if (retry === "expiry") {
              repeatedToken = seed.credential;
              try {
                const refused = await rotate();
                assert.equal(refused.statusCode, 500, refused.body);
              } finally {
                repeatedToken = undefined;
              }
            } else {
              assert.equal((await maintainWithReissuedToken(seed.credential)).failed, true);
            }
            const reissued = await readReceipt(id);
            assert.notEqual(reissued.version, retired.version);
            assert.equal(Date.parse(reissued.expiresAt), 0);
            assert.equal(reissued.providerRevoked, undefined);
            assert.equal(Date.parse(reissued.providerExpiresAt), Date.now() + 3_600_000);
            assert.equal((await rotate()).statusCode, 409);
            github.setRevokeStatus(204);
            tokenLifetimeMs = 300_000;
            const attempts = revocations().length;
            const recovered = await rotate();
            assert.equal(recovered.statusCode, 200, recovered.body);
            assert.notEqual((await readReceipt(id)).version, retired.version);
            assert.equal(revocations().length, attempts + 1);
            assert.equal(revocations().at(-1)?.tokenIndex, index);
            const removed = await active.request("DELETE", path);
            assert.equal(removed.statusCode, 204, removed.body);
            continue;
          }
          // An already revoked bearer may no longer authenticate a second DELETE.
          github.setIssueStatus(503);
          github.setRevokeStatus(401);
          const path = `${base}/credential-sources/${id}`;
          const lookup = () =>
            state.read((view) => view.credentialSources.findCredentialSource(namespaceId, id));
          let deletion = await active.request("DELETE", path);
          if (status === 503) {
            assert.equal(deletion.statusCode, 409, deletion.body);
            assert.equal(deletion.json().error.code, "RESOURCE_CONFLICT");
            assert.equal((await lookup())?.state, "deleting");
            assert.equal((await readReceipt(id)).version, retired.version);
            assert.equal(revocations().length, before + 2);
            assert.equal(revocations().at(-1)?.tokenIndex, index);
            github.setRevokeStatus(204);
            deletion = await active.request("DELETE", path);
          }
          assert.equal(deletion.statusCode, 204, deletion.body);
          assert.equal(await lookup(), undefined);
          assert.deepEqual(
            revocations()
              .slice(before)
              .map(({ tokenIndex }) => tokenIndex),
            status === 204 ? [index] : [index, index, index],
          );
        } finally {
          github.setIssueStatus(201);
          github.setRevokeStatus(204);
          wrongRepository = false;
          tokenLifetimeMs = 3_600_000;
        }
      }
    } finally {
      t.mock.timers.reset();
      await clock.advance(0, Date.now() - clock.wallNow());
    }

    // A signed-in rotation delivers the newly issued token to this exact target.
    const rotated = await active.request("POST", rotatePath);
    assert.equal(rotated.statusCode, 200, rotated.body);
    const delivered = await readLatestMint();
    assert.equal(delivered.deliveryPending, undefined);
    assert.notEqual(delivered.version, repoVersion);
    const refresh = readRefresh();
    const token = readRefreshSecretToken();
    assert.ok(token?.value === delivered.credential);
    assert.equal(token.version, delivered.version);

    // Withdraw while the next rotation is reading the target, after GitHub issues the token.
    const mints = github.issuesOfTokens.length;
    let withdrawal: Awaited<ReturnType<typeof active.request>> | undefined;
    const read = kube.read.bind(kube);
    const hook = t.mock.method(kube, "read", async (...args: Parameters<typeof read>) => {
      const result = await read(...args);
      const { kind, metadata } = args[0];
      if (
        kind === "Secret" &&
        metadata?.name === refreshName &&
        !withdrawal &&
        github.issuesOfTokens.length > mints
      ) {
        withdrawal = await active.request(
          "POST",
          `${base}/agents/${agentId}/credential-sources/${sourceId}/withdraw`,
        );
      }
      return result;
    });
    const refused = await active.request("POST", rotatePath);
    hook.mock.restore();
    assert.ok(withdrawal);
    assert.equal(withdrawal.statusCode, 202, withdrawal.body);
    assert.equal(withdrawal.json().data.state, "pending");

    // A failed delivery does not roll back the provider mint or TokenService custody.
    assert.equal(refused.statusCode, 503, refused.body);
    assert.equal(refused.json().error.code, "DEPENDENCY_UNAVAILABLE");
    assert.equal(github.issuesOfTokens.length, mints + 1);
    const pending = await readLatestMint();
    assert.equal(pending.deliveryPending, true);
    assert.notEqual(pending.version, delivered.version);
    assert.ok(pending.credential !== delivered.credential);
    const unchanged = readRefresh();
    assert.equal(unchanged.resourceVersion, refresh.resourceVersion);
    assert.ok(unchanged.payload === refresh.payload);
    assert.equal(
      (await active.boxed.resolveAgentChat(principal.id, agentId, namespaceId)).revision?.id,
      revisionId,
    );
    await assertRenewal(false, "Pending Source withdrawal must block offline renewal");

    // Check direct API and repository coexistence through deployment admission.
    const ghUserTemplate = await active.request("POST", "/connection-templates", {
      namespaceId,
      displayName: "GitHub User Direct API",
      mode: "static",
      destinations: [{ host: "api.github.com", port: 443, path: "/user", method: "GET" }],
    });
    assert.equal(ghUserTemplate.statusCode, 201, ghUserTemplate.body);
    const ghUserSource = await active.request("POST", `${base}/credential-sources`, {
      name: "GitHub User Direct Source",
      type: "static",
      connectionTemplateId: ghUserTemplate.json().data.id,
      secret: `ghp-user-direct-${randomUUID()}`,
    });
    assert.equal(ghUserSource.statusCode, 201, ghUserSource.body);

    // Clear the synthetic active revision from the offline renewal checks above so we can deploy
    // successor revisions exercising api.github.com:443 coexistence on Strands Box.
    await pool.query(
      `UPDATE occ.agents
         SET active_revision_id = NULL, desired_runtime_state = 'stopped'
       WHERE namespace_id = $1 AND id = $2`,
      [namespaceId, agentId],
    );

    const coexistBox = await makeBoxRuntime(agentGrant);
    // Read has no PR route. Even when OCC deduplicates the identical GET, the
    // repository metadata request must stay public. Write also tests a subtree
    // that covers both metadata and PR creation.
    for (const [access, path] of [
      ["read", `/repos/${fixtureRepository}`],
      ["write", `/repos/${fixtureRepository}/**`],
    ] as const) {
      const template = await coexistBox.request("POST", "/connection-templates", {
        namespaceId,
        displayName: `GitHub Repo Overlap Direct API ${access}`,
        mode: "static",
        destinations: [{ host: "api.github.com", port: 443, path, method: "GET" }],
      });
      assert.equal(template.statusCode, 201, template.body);
      const source = await coexistBox.request("POST", `${base}/credential-sources`, {
        name: `GitHub Overlap Direct Source ${access}`,
        type: "static",
        connectionTemplateId: template.json().data.id,
        secret: `ghp-overlap-direct-${randomUUID()}`,
      });
      assert.equal(source.statusCode, 201, source.body);
      const patchOverlap = await coexistBox.request("PATCH", `${base}/agents/${agentId}`, {
        repositoryAccess: repositoryAccess(access),
        configurationId: configRes.json().data.id,
        credentialSources: [
          { sourceId: modelSourceId },
          { sourceId: source.json().data.id, environment: "DIRECT_OVERLAP_TOKEN" },
        ],
      });
      assert.equal(patchOverlap.statusCode, 200, patchOverlap.body);
      const deployOverlap = await coexistBox.request(
        "POST",
        `${base}/agents/${agentId}/deploy`,
        {},
      );
      assert.equal(deployOverlap.statusCode, 409, deployOverlap.body);
      assert.match(
        deployOverlap.json().error.message,
        access === "read"
          ? /public repository request/u
          : /overlaps the model route, a repository route or another binding/u,
        deployOverlap.body,
      );
    }

    // A host the Box Driver does not list names the setting an administrator must change.
    const unlistedTemplate = await coexistBox.request("POST", "/connection-templates", {
      namespaceId,
      displayName: "Unlisted Direct API",
      mode: "static",
      destinations: [{ host: "api.unlisted.example", port: 443, path: "/v1/**", method: "GET" }],
    });
    assert.equal(unlistedTemplate.statusCode, 201, unlistedTemplate.body);
    const unlistedSource = await coexistBox.request("POST", `${base}/credential-sources`, {
      name: "Unlisted Direct Source",
      type: "static",
      connectionTemplateId: unlistedTemplate.json().data.id,
      secret: `unlisted-direct-${randomUUID()}`,
    });
    assert.equal(unlistedSource.statusCode, 201, unlistedSource.body);
    const patchUnlisted = await coexistBox.request("PATCH", `${base}/agents/${agentId}`, {
      configurationId: configRes.json().data.id,
      credentialSources: [
        { sourceId: modelSourceId },
        { sourceId: unlistedSource.json().data.id, environment: "DIRECT_UNLISTED_TOKEN" },
      ],
    });
    assert.equal(patchUnlisted.statusCode, 200, patchUnlisted.body);
    const deployUnlisted = await coexistBox.request("POST", `${base}/agents/${agentId}/deploy`, {});
    assert.equal(deployUnlisted.statusCode, 409, deployUnlisted.body);
    assert.equal(
      deployUnlisted.json().error.message,
      "Strands Box does not list api.unlisted.example:443 in policy.network.endpoints. An Installation administrator must add it to the Strands Box Driver configuration.",
    );

    // Direct /user coexists with PR creation and public metadata.
    const patchDisjoint = await coexistBox.request("PATCH", `${base}/agents/${agentId}`, {
      configurationId: configRes.json().data.id,
      credentialSources: [
        { sourceId: modelSourceId },
        { sourceId: ghUserSource.json().data.id, environment: "DIRECT_USER_TOKEN" },
      ],
    });
    assert.equal(patchDisjoint.statusCode, 200, patchDisjoint.body);
    const deployCoexist = await coexistBox.request("POST", `${base}/agents/${agentId}/deploy`, {});
    assert.equal(deployCoexist.statusCode, 202, deployCoexist.body);
    const coexistRev = await coexistBox.boxed.transact((unit) =>
      unit.revisions.findRevision(namespaceId, agentId, deployCoexist.json().data.id),
    );
    assert.deepEqual(
      coexistRev?.credentialDeployment?.bindings.map(({ consumer }) => consumer.kind).sort(),
      ["credential_source", "model", "repository"],
    );
  };
}

test(
  "renews migration-narrowed GitHub App Sources and refuses ConfigMap-withheld pull_requests scopes until replacement",
  {
    skip: databaseUrl ? false : "Set OCC_TEST_DATABASE_URL to a migrated PostgreSQL fixture.",
  },
  async (t) => {
    const { controller, createApp, inject, principal, state, pool } = await createPostgresAgentApp(
      t,
      {
        label: "staged-repository-pre-change-source-upgrade",
        authSecret: "staged-repository-pre-change-source-upgrade-secret",
        requestAudit: true,
        controllerOptions: {
          ...installationControllerOptions(undefined),
          iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()),
        },
      },
    );
    await controller.applyIAMConfiguration();
    const createdNamespace = await inject("POST", "/namespaces", {
      name: `Pre-change Source ${randomUUID()}`,
    });
    assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
    const namespaceId: string = createdNamespace.json().data.id;
    t.after(() => settleNamespaceWork([namespaceId]));
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const base = `/namespaces/${namespaceId}`;
    const { core, driver } = useInstallationSecretDriver(controller);
    const store = driver.privateSecrets;
    assert.ok(store);

    const broadPermissions = {
      actions: "read",
      contents: "write",
      issues: "write",
      metadata: "read",
      pull_requests: "write",
      workflows: "write",
    } as const;
    // Migration 0105 narrows persisted Sources using SQL scope data alone; it retains
    // pull_requests: write when contents=write and pull_requests=write.
    const sqlNarrowedPermissions = {
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      workflows: "write",
    } as const;
    // When Namespace ConfigMap apiLimits withholds PR creation, runtime policy omits pull_requests.
    const withheldPrPermissions = {
      contents: "write",
      metadata: "read",
      workflows: "write",
    } as const;
    const prEnabledRepo = { repositoryId: "74", repository: "fixture/pr-enabled" };
    const registryPath = join(
      await temporaryDirectory(t, "occ-git-pre-change-source-registry-"),
      "registry.json",
    );
    const backend = {
      id: "repository-pre-change-source-github",
      type: "github" as const,
      configuration: { registryPath },
      drivers: { repo: "repository-pre-change-source-policy" },
    };
    await writeFile(
      registryPath,
      JSON.stringify({
        version: 1,
        backendId: backend.id,
        providerInstanceId: "repository-pre-change-source-provider",
        appId: fixtureAppId,
        githubInstallationId: fixtureInstallationId,
        maximumDurationSeconds: 600,
        repositories: [
          {
            repository: fixtureRepository,
            repositoryRef: "app",
            namespaces: [
              {
                namespaceId,
                profiles: ["github-repository"],
                nativeGit: "v1",
                permissions: broadPermissions,
                apiLimits: { pull_requests: "read" },
              },
            ],
          },
          {
            repository: prEnabledRepo.repository,
            repositoryRef: "pr-enabled",
            namespaces: [
              {
                namespaceId,
                profiles: ["github-repository"],
                nativeGit: "v1",
                permissions: broadPermissions,
              },
            ],
          },
        ],
      }),
      { mode: 0o644 },
    );

    const clock = createControlledClock();
    const tls = await createTlsMaterial(t);
    const github = createGitHubProtocol({
      clock,
      repository: fixtureRepository,
      repositoryId: fixtureRepositoryId,
      expectedRepositoryIds: [fixtureRepositoryId, prEnabledRepo.repositoryId],
      allowRequestedSubset: true,
      additionalRepositories: [prEnabledRepo],
      additionalPermissions: [sqlNarrowedPermissions, withheldPrPermissions],
    });
    const apiOrigin = await listen(t, createServer(tls, github.handleRequest));

    const installation = {
      ...buildSandboxInstallation(),
      iam: defaultUsersIAM(),
      sandboxNetworkPolicyCeiling: [
        {
          id: "model",
          binary: OPEN_SHELL_CODEX_BINARIES[0]!,
          host: "chatgpt.com",
          ports: [{ from: 443, to: 443 }],
        },
        {
          id: "repository-metadata",
          binary: "/usr/bin/curl",
          host: "api.github.com",
          ports: [{ from: 443, to: 443 }],
        },
      ],
      repositoryNetworkPolicyCeiling: [
        { repository: fixtureRepository, access: "write" as const },
        { repository: prEnabledRepo.repository, access: "write" as const },
      ],
      runtime: { nativeWorkerSupport: "custom-image" },
    };
    installation.drivers.compute.configuration.images = {
      ...installation.drivers.compute.configuration.images,
      gateway: fixtureRelease.gateway,
      agent: fixtureRelease.agent,
    };
    const sandboxConfiguration = installation.drivers.sandbox.configuration;
    sandboxConfiguration.integrationMode = "service";
    sandboxConfiguration.kubernetes.sandboxDataMount.mountPath = "/sandbox/oce/workspace";
    sandboxConfiguration.policy.networkPolicies[0]!.endpoints[0]!.host = "baseline.example.test";
    Object.assign(installation.drivers, {
      token_service: { id: "occ", configuration: {} },
    });
    installation.drivers.compute.id = controller.selectedDriver("compute").id;
    Reflect.deleteProperty(installation.drivers.compute.configuration.network, "gatewayClients");
    Object.assign(installation.drivers.compute.configuration.network, {
      pluginStatusProxySourceCidrs: ["127.0.0.1/32"],
    });
    Object.assign(installation.drivers.compute.configuration, {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "occ-system",
        envoyNamespace: "envoy",
      },
    });
    const workspace = core.addNamespace(namespaceId);
    const namespaceObject = core.namespaces.get(workspace);
    assert.ok(namespaceObject);
    Object.assign(namespaceObject, { apiVersion: "v1", kind: "Namespace" });
    const gatewayClient = workspaceGatewayClient([
      {
        id: "controlled-pre-change-workspace",
        name: workspace,
        labels: {
          "app.kubernetes.io/managed-by": "openclaw-enterprise",
          "openclaw.dev/namespace-id": namespaceId,
        },
      },
    ]);
    // Renewal must enumerate the Workspace even when no Sandbox has attached a Provider yet.
    let recipientChecks = 0;
    gatewayClient.listSandboxes = async (targetWorkspace) => {
      assert.equal(targetWorkspace, workspace);
      recipientChecks++;
      return [...gatewayClient.sandboxes.values()].filter(
        (sandbox) => sandbox.workspace === targetWorkspace,
      );
    };
    const runtime = await loadInstallationFile(
      t,
      {
        ...installation,
        backend: [...installation.backend, backend],
        repository: { id: backend.drivers.repo, configuration: { sessionDurationSeconds: 600 } },
      },
      {
        createOpenShellBackend: (definition) =>
          createOpenShellBackend(definition, { gatewayClient }),
      },
    );
    assert.ok(runtime?.repositoryRegistry && runtime.repositoryAdmission);
    Reflect.set(
      runtime.computeDriver,
      "apiClients",
      Promise.resolve({
        core,
        apps: {
          async listNamespacedDeployment() {
            return { items: [] };
          },
        },
      }),
    );
    const delivery = credentialSourceDeliveryBinding(runtime);
    assert.ok(delivery);
    const nativeController = OpenClawController.forInstallation(
      controller.installation,
      {
        state,
        ...installationControllerOptions(runtime.installation, runtime.repositoryRegistry),
        credentialSourceDelivery: delivery,
        namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
        backends: runtime.installation.backend,
      },
      runtime.repositoryAdmission,
    );
    for (const capability of ["iam", "configuration", "secret"] as const) {
      const selected = controller.selectedDriver(capability);
      nativeController.registerDriver(selected);
      nativeController.selectDriver(capability, selected.id);
    }
    nativeController.registerDriver(runtime.computeDriver);
    nativeController.selectDriver("compute", runtime.computeDriver.id);
    installSelectedSandboxDrivers(nativeController, runtime);
    await seedTokenServiceStoreIdentity(pool, store, controller.installation.id, driver.id);
    const owner = await installTokenServiceDriver(
      nativeController,
      { ...runtime, secretDriver: driver },
      state,
      { githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock } },
    );
    assert.ok(owner);
    const app = createApp(nativeController);
    assert.ok(owner instanceof OCCTokenServiceDriver);
    const request = (
      method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
      url: string,
      body?: unknown,
    ) => inject(method, url, body, app);

    const appKey = github.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const client = await request("POST", "/credential-clients", {
      kind: "github-app",
      displayName: "Pre-change upgrade GitHub App",
      appId: fixtureAppId,
      privateKey: appKey,
    });
    assert.equal(client.statusCode, 201, client.body);
    const clientId: string = client.json().data.id;
    const instanceId = nativeController.currentTokenServiceInstanceId();

    const preChangeIssuer = createGitHubAppSourceIssuer({ apiOrigin, ca: tls.ca, clock });

    // 1. Post-migration continuity: a Source narrowed by migration 0105 for a repository without
    // Namespace apiLimits blocking PR creation matches runtime policy and renews seamlessly.
    const migratedSourceId = `cs_${randomUUID()}`;
    const migratedScope = {
      appId: fixtureAppId,
      installationId: fixtureInstallationId,
      repositories: [prEnabledRepo],
      permissions: sqlNarrowedPermissions,
    };
    const migratedToken = await preChangeIssuer.mintInstallationToken(
      migratedScope,
      appKey,
      t.signal,
    );
    await state.transact(({ credentialSources }) =>
      credentialSources.createCredentialSource({
        id: migratedSourceId,
        namespaceId,
        name: "Migrated narrowed GitHub Source",
        type: "github-app-installation",
        credentialClientId: clientId,
        ownerCapability: "token_service",
        tokenServiceInstanceId: instanceId,
        state: "ready",
        scope: migratedScope,
        createdAt: new Date().toISOString(),
      }),
    );
    const migratedStorage = {
      installationId: controller.installation.id,
      id: JSON.stringify([
        "token_service",
        instanceId,
        "credential_source",
        namespaceId,
        migratedSourceId,
      ]),
    };
    await store.create(
      migratedStorage,
      JSON.stringify({
        credential: migratedToken.credential,
        version: `migrated-v1-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        providerExpiresAt: migratedToken.providerExpiresAt,
      }),
    );
    const migratedInstance = {
      sourceRef: { kind: "credential_source" as const, namespaceId, id: migratedSourceId },
      tokenServiceInstanceId: instanceId,
    };
    const migratedResolved = await owner.resolveCredential(migratedInstance, t.signal);
    assert.equal(migratedResolved.credential, migratedToken.credential);
    const checksBeforeRenewal = recipientChecks;
    await owner.forceRefresh(migratedInstance, t.signal);
    assert.ok(recipientChecks > checksBeforeRenewal);
    const renewalDelivered = await store.withValue(
      migratedStorage,
      async (value) => !Object.hasOwn(JSON.parse(value), "deliveryPending"),
    );
    assert.equal(renewalDelivered, true);
    assert.equal(github.issuesOfTokens.length, 2);
    assert.deepEqual(github.issuesOfTokens[1]!.permissions, sqlNarrowedPermissions);
    const migratedRefreshed = await owner.resolveCredential(migratedInstance, t.signal);
    assert.notEqual(migratedRefreshed.version, migratedResolved.version);

    // 2. Single Namespace ConfigMap apiLimits caveat: migration 0105 keeps pull_requests: write
    // when the Source declared contents=write and pull_requests=write, because SQL does not read
    // the external Namespace ConfigMap apiLimits. Runtime revalidation refuses that Source cleanly.
    const preChangeSourceId = `cs_${randomUUID()}`;
    const preChangeScope = {
      appId: fixtureAppId,
      installationId: fixtureInstallationId,
      repositories: [{ repositoryId: fixtureRepositoryId, repository: fixtureRepository }],
      permissions: sqlNarrowedPermissions,
    };
    const preChangeToken = await preChangeIssuer.mintInstallationToken(
      preChangeScope,
      appKey,
      t.signal,
    );
    assert.equal(github.issuesOfTokens.length, 3);
    assert.deepEqual(github.issuesOfTokens[2]!.permissions, sqlNarrowedPermissions);
    await state.transact(({ credentialSources }) =>
      credentialSources.createCredentialSource({
        id: preChangeSourceId,
        namespaceId,
        name: "ConfigMap-withheld-PR GitHub Source",
        type: "github-app-installation",
        credentialClientId: clientId,
        ownerCapability: "token_service",
        tokenServiceInstanceId: instanceId,
        state: "ready",
        scope: preChangeScope,
        createdAt: new Date().toISOString(),
      }),
    );
    const preChangeStorage = {
      installationId: controller.installation.id,
      id: JSON.stringify([
        "token_service",
        instanceId,
        "credential_source",
        namespaceId,
        preChangeSourceId,
      ]),
    };
    const preChangeReceipt = {
      credential: preChangeToken.credential,
      version: `prechange-v1-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      providerExpiresAt: preChangeToken.providerExpiresAt,
    };
    await store.create(preChangeStorage, JSON.stringify(preChangeReceipt));

    // Confirm PostgreSQL refuses in-place mutation of github_app_scope under occ_app.
    await assert.rejects(
      pool.query("UPDATE occ.credential_sources SET github_app_scope=$2::jsonb WHERE id=$1", [
        preChangeSourceId,
        JSON.stringify({ ...preChangeScope, permissions: withheldPrPermissions }),
      ]),
      { code: "42501", message: /permission denied for table credential_sources/ },
    );
    const persistedPreChange = await pool.query<{ permissions: Record<string, string> }>(
      "SELECT github_app_scope->'permissions' AS permissions FROM occ.credential_sources WHERE id=$1",
      [preChangeSourceId],
    );
    assert.deepEqual(persistedPreChange.rows[0]?.permissions, sqlNarrowedPermissions);

    // Resolution, forced renewal, and due maintenance reject the ConfigMap-withheld-PR Source
    // without minting a token carrying pull_requests: write.
    const preChangeInstance = {
      sourceRef: { kind: "credential_source" as const, namespaceId, id: preChangeSourceId },
      tokenServiceInstanceId: instanceId,
    };
    await assert.rejects(
      () => owner.resolveCredential(preChangeInstance, t.signal),
      /The GitHub App Source scope is no longer approved\./,
    );
    await assert.rejects(
      () => owner.forceRefresh(preChangeInstance, t.signal),
      /The GitHub App Source scope is no longer approved\./,
    );
    const preUpgradeMaintenance = await owner.maintainGitSources(100);
    assert.equal(preUpgradeMaintenance.failed, true);
    assert.equal(github.issuesOfTokens.length, 3);

    // Supported Agent deployment skips the rejected Source, enrolls a replacement Source
    // omitting pull_requests, and binds the revision to the replacement.
    const modelSource = await owner.createSource(
      {
        type: "oauth2-refresh-token",
        namespaceId,
        name: "Codex account",
        consent: {
          kind: "builtin_codex",
          ownerPrincipalId: principal.id,
          account: {
            accountId: "fixture-pre-change-upgrade-account",
            planType: "plus",
            isFedramp: false,
          },
        },
        grant: {
          accessToken: randomUUID(),
          refreshToken: randomUUID(),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          requestedScopes: ["openid"],
          grantedScopes: ["openid"],
        },
      },
      t.signal,
    );
    const config = await request("POST", `${base}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-4.1"),
    });
    assert.equal(config.statusCode, 201, config.body);
    const agent = await request("POST", `${base}/agents`, {
      name: `Pre-change upgrade Agent ${randomUUID()}`,
      configurationId: config.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "credential_source", sourceId: modelSource.id },
      credentialSources: [{ sourceId: modelSource.id }],
      repositoryAccess: {
        githubAppClientId: clientId,
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: "app", access: "write" }],
      },
    });
    assert.equal(agent.statusCode, 201, agent.body);
    const agentId: string = agent.json().data.id;

    const deployed = await request("POST", `${base}/agents/${agentId}/deploy`, {});
    assert.equal(deployed.statusCode, 202, deployed.body);
    assert.equal(github.issuesOfTokens.length, 4);
    assert.deepEqual(github.issuesOfTokens[3]!.permissions, withheldPrPermissions);

    const revisions = await state.read((view) =>
      view.revisions.listRevisions(namespaceId, agentId),
    );
    assert.equal(revisions.length, 1);
    const repoBinding = revisions[0]!.credentialDeployment?.bindings.find(
      ({ consumer }) => consumer.kind === "repository",
    );
    assert.ok(repoBinding);
    const replacementSourceId = repoBinding.sourceRef.id;
    assert.notEqual(replacementSourceId, preChangeSourceId);

    const persistedReplacement = await pool.query<{ permissions: Record<string, string> }>(
      "SELECT github_app_scope->'permissions' AS permissions FROM occ.credential_sources WHERE id=$1",
      [replacementSourceId],
    );
    assert.deepEqual(persistedReplacement.rows[0]?.permissions, withheldPrPermissions);

    const replacementInstance = {
      sourceRef: { kind: "credential_source" as const, namespaceId, id: replacementSourceId },
      tokenServiceInstanceId: instanceId,
    };
    const initialResolved = await owner.resolveCredential(replacementInstance, t.signal);
    assert.ok(initialResolved.credential);
    assert.ok(initialResolved.version);

    // Forced renewal rotates the replacement Source with narrowed permissions.
    await owner.forceRefresh(replacementInstance, t.signal);
    assert.equal(github.issuesOfTokens.length, 5);
    assert.deepEqual(github.issuesOfTokens[4]!.permissions, withheldPrPermissions);
    const forcedResolved = await owner.resolveCredential(replacementInstance, t.signal);
    assert.notEqual(forcedResolved.version, initialResolved.version);
    assert.notEqual(forcedResolved.credential, initialResolved.credential);

    // Scheduled due maintenance renews the replacement Source even while the unreferenced
    // ConfigMap-withheld-PR Source row still exists, without minting for it.
    const replacementStorage = {
      installationId: controller.installation.id,
      id: JSON.stringify([
        "token_service",
        instanceId,
        "credential_source",
        namespaceId,
        replacementSourceId,
      ]),
    };
    const beforeDue = await store.withValue(replacementStorage, async (value) => JSON.parse(value));
    // An OpenShell installation ignores a longer lead left by a prior delivery selection.
    const now = Date.now();
    await clock.advance(now - clock.wallNow());
    await store.update(
      replacementStorage,
      JSON.stringify({
        ...beforeDue,
        renewalLeadMs: 120_000,
        expiresAt: new Date(now + 45_001).toISOString(),
      }),
    );
    t.mock.timers.enable({ apis: ["Date"], now });
    try {
      await owner.maintainGitSources(100);
      assert.equal(github.issuesOfTokens.length, 5);
      await clock.advance(1);
      t.mock.timers.tick(1);
      await owner.maintainGitSources(100);
    } finally {
      t.mock.timers.reset();
    }
    assert.equal(github.issuesOfTokens.length, 6);
    assert.deepEqual(github.issuesOfTokens[5]!.permissions, withheldPrPermissions);
    const dueResolved = await owner.resolveCredential(replacementInstance, t.signal);
    assert.notEqual(dueResolved.version, forcedResolved.version);
    assert.notEqual(dueResolved.credential, forcedResolved.credential);
    assert.deepEqual(
      await store.withValue(preChangeStorage, async (value) => JSON.parse(value)),
      preChangeReceipt,
    );

    // The unreferenced ConfigMap-withheld-PR Source retires cleanly through the supported delete API,
    // revoking its provider token and deleting the row.
    const revocationsBeforeDelete = github.trace.filter(
      ({ method, target }) => method === "DELETE" && target === "/installation/token",
    ).length;
    const deleted = await request("DELETE", `${base}/credential-sources/${preChangeSourceId}`);
    assert.equal(deleted.statusCode, 204, deleted.body);
    assert.equal(
      (await pool.query("SELECT 1 FROM occ.credential_sources WHERE id=$1", [preChangeSourceId]))
        .rowCount,
      0,
    );
    const revocationsAfterDelete = github.trace.filter(
      ({ method, target }) => method === "DELETE" && target === "/installation/token",
    );
    assert.equal(revocationsAfterDelete.length, revocationsBeforeDelete + 1);
    assert.equal(revocationsAfterDelete.at(-1)?.tokenIndex, github.issuesOfTokens[2]!.index);

    // When a running Agent's active revision is bound to a ConfigMap-withheld-PR Source whose
    // persisted scope retained pull_requests: write, renewal refuses cleanly without minting,
    // revoking, or rewriting custody, so the Agent keeps its last token until expiry.
    const boundSourceId = `cs_${randomUUID()}`;
    const boundToken = await preChangeIssuer.mintInstallationToken(
      preChangeScope,
      appKey,
      t.signal,
    );
    await state.transact(({ credentialSources }) =>
      credentialSources.createCredentialSource({
        id: boundSourceId,
        namespaceId,
        name: "ConfigMap-withheld-PR GitHub Source bound to a running Agent",
        type: "github-app-installation",
        credentialClientId: clientId,
        ownerCapability: "token_service",
        tokenServiceInstanceId: instanceId,
        state: "ready",
        scope: preChangeScope,
        createdAt: new Date().toISOString(),
      }),
    );
    const boundStorage = {
      installationId: controller.installation.id,
      id: JSON.stringify([
        "token_service",
        instanceId,
        "credential_source",
        namespaceId,
        boundSourceId,
      ]),
    };
    const boundReceipt = {
      credential: boundToken.credential,
      version: `prechange-bound-v1-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      providerExpiresAt: boundToken.providerExpiresAt,
    };
    await store.create(boundStorage, JSON.stringify(boundReceipt));
    const boundRevisionId = `rev_${randomUUID()}`;
    const boundRevision = await state.transact((unit) =>
      unit.revisions.createRevision({
        ...JSON.parse(
          JSON.stringify(revisions[0])
            .replaceAll(revisions[0]!.id, boundRevisionId)
            .replaceAll(replacementSourceId, boundSourceId),
        ),
        revision: revisions[0]!.revision + 1,
      }),
    );
    assert.equal(
      (
        await state.transact((unit) =>
          unit.agents.compareAndSetActiveRevision(
            namespaceId,
            agentId,
            undefined,
            boundRevision.id,
          ),
        )
      )?.activeRevisionId,
      boundRevision.id,
    );
    const boundInstance = {
      sourceRef: { kind: "credential_source" as const, namespaceId, id: boundSourceId },
      tokenServiceInstanceId: instanceId,
    };
    const mintsBeforeBound = github.issuesOfTokens.length;
    const revocationsBeforeBound = github.trace.filter(
      ({ method, target }) => method === "DELETE" && target === "/installation/token",
    ).length;
    // The scheduled maintenance loop logs GIT_SOURCE_RENEWAL_FAILED whenever this reports failed.
    assert.equal((await owner.maintainGitSources(100)).failed, true);
    await assert.rejects(
      () => owner.forceRefresh(boundInstance, t.signal),
      /The GitHub App Source scope is no longer approved\./,
    );
    await assert.rejects(
      () => owner.resolveCredential(boundInstance, t.signal),
      /The GitHub App Source scope is no longer approved\./,
    );
    assert.equal(github.issuesOfTokens.length, mintsBeforeBound);
    assert.equal(
      github.trace.filter(
        ({ method, target }) => method === "DELETE" && target === "/installation/token",
      ).length,
      revocationsBeforeBound,
    );
    assert.deepEqual(
      await store.withValue(boundStorage, async (value) => JSON.parse(value)),
      boundReceipt,
    );
  },
);
