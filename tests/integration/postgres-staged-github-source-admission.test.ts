import { metadataPaths, metadataGlobs } from "../fixtures/github-metadata.ts";
import { caseDatabasesAvailable, prepareCaseDatabase } from "../helpers/postgres-platform-state.ts";
import { managedBoxSelection, selection as boxSelection } from "../fixtures/strands-box.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import pg from "pg";

import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { RenewableAccessTokens } from "../../apps/controller/src/backends/token-service/oauth-connection.ts";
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
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import {
  bindGitHubApp,
  installTokenServiceDriver,
} from "../../apps/controller/src/composition/token-service.ts";
import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { githubPullRequestCreationRequest } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { OPEN_SHELL_CODEX_BINARIES } from "../../apps/controller/src/drivers/sandbox/openshell/codex-artifacts.ts";
import { compileOpenShellCredentialPolicy } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import { PUBLIC_GIT_READ_RULE_NAME } from "../../apps/controller/src/drivers/sandbox/openshell/git-network-policy.ts";
import {
  MANAGED_POLICY_BASELINE,
  openShellPolicyBaselineDigest,
} from "../../apps/controller/src/drivers/sandbox/openshell/policy.ts";
import type { OpenShellSandboxProviderStatus } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { stagedCredentialPolicies } from "../../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts";
import { OCCPluginDriver } from "../../apps/controller/src/drivers/plugin/index.ts";
import { GITHUB_ACTIONS_DOWNLOAD_HOSTS } from "../../apps/controller/src/drivers/repo/github/actions-downloads.ts";
import { compileStockRoutes } from "../../apps/controller/src/drivers/sandbox/strands-box/config.ts";
import { validateStockRevision } from "../../apps/controller/src/drivers/sandbox/strands-box/model.ts";
import type { StrandsBoxOptions } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import { refreshCodexOAuthGrant } from "../../apps/controller/src/drivers/token-service/codex-device-authorization.ts";
import { createGitHubAppSourceIssuer } from "../../apps/controller/src/connections/github-app-issuer.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import {
  ANY_EXECUTABLE,
  isNativeStagedRepositoryRevision,
  type AgentRevision,
  type ComputeRevisionContext,
  type CredentialSource,
  type DeploymentRequestMatch,
} from "../../packages/contracts/src/index.ts";
import type {
  AgentWire,
  RepositoryOptionListResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { repositoryRemovalWorkKey } from "../../packages/occ/src/repository-withdrawal.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  createDedicatedDeployEnrollmentFixture,
  createDedicatedDeployKubernetesFixture,
} from "../conformance/kubernetes-dedicated-deploy-fixture.ts";
import { digest } from "../helpers/kubernetes-routed-scenarios.mjs";
import { createControlledClock } from "../fixtures/repository-credentials/clock.ts";
import { createTlsMaterial, listen } from "../fixtures/repository-credentials/process.ts";
import {
  createGitHubProtocol,
  fixtureAppId,
  fixtureInstallationId,
  fixtureRepository,
  fixtureRepositoryId,
} from "../fixtures/repository-credentials/github/protocol.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { fixtureRelease } from "../helpers/inspected-workspace-release.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { useInstallationSecretDriver } from "../helpers/kubernetes-secret-core.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, testPool } from "../helpers/postgres-database.mjs";
import { insertRetiredRevision } from "../helpers/postgres-retired-revision.ts";
import { makeWorkDue } from "../helpers/postgres-worker-revision-queue.ts";
import { WITHDRAWAL_SOURCE_NOT_USED } from "../helpers/refusal-credential-admission.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { buildSandboxInstallation } from "./sandbox-driver-installation-fixture.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

import {
  deploymentPermissions,
  liveDeploymentPermissions,
  settleNamespaceWork,
  namespaceMember,
  deployWithTemporaryOperate,
  seedTokenServiceStoreIdentity,
  withInstallationSecret,
  type MemberFixture,
} from "./staged-github-admission-fixture.ts";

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

test(
  "repository token admission freezes Git-only grants and records a potential Provider copy",
  { skip: databaseUrl ? false : "Set OCC_TEST_DATABASE_URL to a migrated PostgreSQL fixture." },
  openShellGitCase("token"),
);

function openShellGitCase(mode: "configured" | "live" | "token") {
  return async (t: TestContext) => {
    // Each Worker must see only this case's revisions. A preceding case leaves queued
    // work whose Gateway and Compute fixtures have already been torn down.
    const databaseUrl = await prepareCaseDatabase(t, {
      lane: "postgres",
      testFile: import.meta.url,
    });
    assert.ok(databaseUrl);
    const commitProxy = await commitAckProxy(databaseUrl);
    const { controller, createApp, inject, principal, state, pool } = await createPostgresAgentApp(
      t,
      {
        label: "staged-repository-source-admission",
        bootstrapDatabaseUrl: databaseUrl,
        transportDatabaseUrl: commitProxy.url,
        // Only business transactions can consume the lost-COMMIT fault.
        stateOptions: { auditPool: testPool(t, { connectionString: databaseUrl, max: 1 }) },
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
        {
          metadata: "read",
          contents: "write",
          issues: "write",
          pull_requests: "read",
          checks: "read",
          statuses: "read",
        },
        { metadata: "read", contents: "write", issues: "write", pull_requests: "write" },
        { metadata: "read", contents: "write", issues: "write" },
        { metadata: "read", contents: "write", pull_requests: "write" },
        { metadata: "read", contents: "read" },
        { metadata: "read", contents: "write" },
        { metadata: "read", contents: "read", actions: "read" },
        { metadata: "read", contents: "read", checks: "read" },
        { metadata: "read", contents: "read", statuses: "read" },
        { metadata: "read", contents: "read", checks: "read", statuses: "read" },
        {
          metadata: "read",
          contents: "write",
          pull_requests: "write",
          checks: "read",
          statuses: "read",
        },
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
    const metadataRequests = (items: readonly { repository: string }[]) =>
      metadataPaths(...items.map(({ repository }) => repository)).map((path) => ({
        binary: ANY_EXECUTABLE,
        host: "api.github.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: { type: "http", method: "GET", path },
      }));
    const installation = {
      ...buildSandboxInstallation(),
      iam: defaultUsersIAM(),
      sandboxNetworkPolicyCeiling: [
        modelGrant,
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

    sandboxConfiguration.kubernetes.sandboxDataMount.mountPath = "/sandbox/oce/workspace";
    sandboxConfiguration.policy.networkPolicies[0]!.endpoints[0]!.host = "baseline.example.test";
    Object.assign(installation.drivers, {
      credential_proxy: { id: "openshell-repository-delivery", implementation: "openshell" },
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
    const detaches: { claim: string; detached: boolean; receiptId: string }[] = [];
    let removalKey: string | undefined;
    let confirmedReceipt: string | undefined;
    let observationError: Error | undefined;
    let lostReplies = 0;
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
        const key = removalKey;
        if (key === undefined) {
          return { detached: true, receiptId };
        }
        const detached = providers.includes(name);
        try {
          const work = await state.read((view) => view.operations.findWork(key));
          assert.ok(work?.state === "claimed" && work.claimToken);
          detaches.push({ claim: work.claimToken, detached, receiptId });
        } catch (error) {
          // Withdrawal treats Gateway errors as pending. Surface failed observations to the test.
          observationError ??= new Error("Could not observe the removal claim", { cause: error });
          throw error;
        }
        if (detaches.length === 1 && detached) {
          lostReplies += 1;
          throw new Error("Lost reply after Gateway persisted the detach receipt");
        }
        return { receiptId };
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
          configuration_instance_id: target.admission.instance_id,
          config_revision: target.admission.config_revision,
          provider_attachment_epoch:
            gateway.sandboxes.get(sandboxName)?.spec?.provider_attachment_epoch,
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
          confirmedReceipt = receiptId;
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
    assert.notEqual(
      runtime.credentialDeliveryRegistration?.ref.id,
      runtime.sandboxDriver?.id,
      "native Repository admission uses a separate Credential Proxy registration",
    );
    const delivery = credentialSourceDeliveryBinding(runtime);
    assert.ok(delivery);
    let admissionTime: Date | undefined;
    const nativeController = OpenClawController.forInstallation(
      controller.installation,
      {
        state,
        ...installationControllerOptions(runtime),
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
    // Bootstrap already saved an empty ceiling. The administrator must explicitly
    // delegate the model route; the later controller's startup seed cannot replace it.
    const ceiling = await nativeController.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    await nativeController.updateInstallationSandboxNetworkPolicyCeiling(
      principal.id,
      ceiling.version,
      installation.sandboxNetworkPolicyCeiling,
    );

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
        (endpoint) =>
          endpoint?.host === "github.com" &&
          asRecord(endpoint.credential_binding)?.provider === providerName,
      );
      assert.ok(gitEndpoint);
      const target = {
        sandboxId: randomUUID(),
        sandboxName,
        loadedPolicy,
        effectivePolicy,
        admission: {
          instance_id: randomUUID(),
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
          [MANAGED_POLICY_BASELINE]: openShellPolicyBaselineDigest(baseline),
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
          assert.ok(source && source.type === "github-app-installation");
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
      await seedTokenServiceStoreIdentity(pool, driver, controller.installation.id);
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
      // Follow the Console picker. Choose the account before requesting its repositories.
      const accounts = await request("GET", `${base}/agents/repository-options`);
      assert.equal(accounts.statusCode, 200);
      const { data, meta }: RepositoryOptionListResponse = accounts.json();
      assert.deepEqual(data, []);
      assert.ok(meta.githubInstallations?.length === 1);
      const { githubAppClientId, githubInstallationId, accountLogin } =
        meta.githubInstallations[0]!;
      assert.equal(accountLogin, "fixture");
      assert.equal(githubAppClientId, clientId);
      assert.equal(githubInstallationId, fixtureInstallationId);
      const pair = { githubAppClientId, githubInstallationId };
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
      // The prompt lists only the two selected repositories, in canonical order.
      const assertAccess = (saved: Readonly<AgentRevision>, permissions: string) =>
        assert.deepEqual(saved.systemPrompt?.addition.match(/^- .+$/gm), [
          `- fixture/repository — ${permissions}`,
          `- fixture/second — ${permissions}`,
        ]);
      assertAccess(
        revision,
        "Git read-only, read issues, read pull requests, read checks, read commit statuses",
      );
      const expectedFamilies = repositories
        .flatMap(({ repository, repositoryId }) => [
          ...["issues", "pulls"].flatMap((family) => [
            `/repos/${repository.toLowerCase()}/${family}/**`,
            `/repositories/${repositoryId}/${family}/**`,
          ]),
          ...["commits", "check-runs", "check-suites"].flatMap((family) => [
            `/repos/${repository.toLowerCase()}/${family}/**`,
            `/repositories/${repositoryId}/${family}/**`,
          ]),
        ])
        .sort();
      const apiRequests = binding.injectionPolicy.allowedRequests.filter(
        (r) => r.host === "api.github.com",
      );
      assert.deepEqual(
        apiRequests.map((r) => r.requestPolicy?.path).sort(),
        [
          ...expectedFamilies,
          ...repositories.flatMap(({ repository }) => metadataPaths(repository)),
        ].sort(),
      );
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
      const cleanup = new Map<string, Readonly<Record<string, unknown>>>();
      const run = async (key: string) => {
        const priorDetaches = detaches.length;
        const worker = createControllerWorker({
          pool: new pg.Pool({ connectionString: databaseUrl }),
          drivers,
          githubAppIssuerOptions,
          pollIntervalMs: 15,
          maxAttempts: 2,
          emit(event) {
            if (key === removalKey && event.workId === key && typeof event.event === "string") {
              cleanup.set(event.event, event);
            }
          },
        });
        try {
          await worker.start();
          return await waitFor(key, async () => {
            const attempted = detaches.length > priorDetaches;
            const work = await state.read((view) => view.operations.findWork(key));
            assert.ifError(observationError);
            if (attempted && work?.state === "queued") {
              return work;
            }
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
      const selected = {
        ...read,
        repositories: read.repositories.filter(
          ({ repositoryRef }) => repositoryRef === surviving.repositoryId,
        ),
      };
      assert.equal(selected.repositories.length, 1);
      assert.equal(selected.repositories[0]!.repository, surviving.repository);
      const peer = await create(selected);
      assert.equal(peer.statusCode, 201, peer.body);
      const { id: peerId, repositoryAssignmentVersion: version }: AgentWire = peer.json().data;
      const { repositoryAssignmentVersion: otherVersion }: AgentWire = created.json().data;
      const peerPath = `${base}/agents/${peerId}`;
      assert.ok(version && otherVersion && version !== otherVersion);
      const empty = { defaultProfile: "github-repository", repositories: [] };
      const clear = (expectedRepositoryAssignmentVersion: string) =>
        request("PATCH", peerPath, {
          configurationId: config.json().data.id,
          expectedRepositoryAssignmentVersion,
          repositoryAccess: empty,
        });
      // Another Agent's valid version must leave the reviewed choice intact.
      const refused = await clear(otherVersion);
      assert.equal(refused.statusCode, 409);
      assert.deepEqual(refused.json().error.details, [
        { path: "/expectedRepositoryAssignmentVersion", code: "INVALID_VALUE" },
      ]);
      const saved = await request("GET", peerPath);
      assert.equal(saved.statusCode, 200);
      assert.deepEqual(saved.json().data.repositoryAccess, selected);
      assert.equal(saved.json().data.repositoryAssignmentVersion, version);
      const other = await request("POST", `${peerPath}/deploy`, {});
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
      const undeployed = await create(writable(["write", "write"]));
      assert.equal(undeployed.statusCode, 201, undeployed.body);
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
        checks: "read",
        statuses: "read",
      });
      // A new Installation cap on the second repository still permits both
      // exact Read revisions, including renewal after the first loses access.
      await setLimit("read");
      // Deploying a saved Write selection is refused with the lowered access as its cause.
      const lowered = await request(
        "POST",
        `${base}/agents/${undeployed.json().data.id}/deploy`,
        {},
      );
      assert.equal(lowered.statusCode, 409, lowered.body);
      assert.equal(lowered.json().error.code, "RESOURCE_CONFLICT");
      assert.match(lowered.json().error.message, /only Read access .* the Namespace grant/);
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
      const publicPaths = repositories
        .map(({ repository }) => `/repos/${repository.toLowerCase()}`)
        .sort();
      const renderedMetadata = publicPaths.flatMap((path) => [path, path + "/**"]).sort();
      const metadataEndpoints = () =>
        effective(target.loadedPolicy).endpoints.filter(
          (endpoint) =>
            endpoint?.host === "api.github.com" && renderedMetadata.includes(String(endpoint.path)),
        );
      // No public rule can shadow the Provider.
      assert.deepEqual(
        metadataEndpoints()
          .map((endpoint) => endpoint?.path)
          .sort(),
        renderedMetadata,
      );
      for (const endpoint of metadataEndpoints()) {
        assert.equal(asRecord(endpoint?.credential_binding)?.provider, provider.name);
        const path = String(endpoint?.path);
        const base = path.replace(/\/\*\*$/u, "");
        const allowed =
          base === path ? [base] : metadataGlobs(base.slice("/repos/".length)).slice(1);
        assert.deepEqual(
          endpoint?.rules,
          allowed.map((p) => ({ allow: { method: "GET", path: p } })),
        );
        assert.deepEqual(
          endpoint?.deny_rules,
          (base === path ? [base] : [base, path]).map((p) => ({ method: "HEAD", path: p })),
        );
      }
      const publicReads = asRecord(revision.sandboxPolicy?.defaults[PUBLIC_GIT_READ_RULE_NAME]);
      assert.ok(publicReads);
      assert.deepEqual(
        asRecord(target.loadedPolicy.network_policies)?.[PUBLIC_GIT_READ_RULE_NAME],
        publicReads,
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
      const discovery = await waitFor("credential client discovery record", async () => {
        const result = await pool.query(
          `SELECT outcome FROM occ.audit_events WHERE actor_id=$1 AND details->>'credentialClientId'=$2
          AND action='openclaw.credential_clients.github_app.discover'`,
          [editor.id, clientId],
        );
        return result.rows.length > 0 ? result : undefined;
      });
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
      const mints = github.issuesOfTokens.length;
      removalKey = key;
      const pending = await run(key);
      assert.equal(pending.state, "queued");
      assert.equal(pending.claimToken, undefined);
      assert.equal(lostReplies, 1);
      assert.equal(detaches.length, 1);
      assert.equal(detachReceipts.size, 1);
      assert.deepEqual(confirmedDetaches, []);
      assert.equal(cleanup.get("worker.completed")?.outcome, "pending");
      assert.equal(cleanup.get("worker.completed")?.code, "REPOSITORY_CLEANUP_PENDING");
      assert.equal(
        cleanup.get("worker.repository-cleanup-warning")?.cause,
        "REPOSITORY_WITHDRAWAL_UNCONFIRMED",
      );
      assert.deepEqual(gateway.sandboxes.get(sandboxName)?.spec?.providers, [modelDelivery.name]);
      const reduced = structuredClone(target.effectivePolicy);

      // The first Worker has stopped. Only the deferred removal is made due for a fresh claim.
      assert.equal((await makeWorkDue(pool, { key, state: "queued" })).rowCount, 1);
      const removed = await run(key);
      removalKey = undefined;
      assert.deepEqual(
        detaches.map(({ detached }) => detached),
        [true, false],
      );
      assert.ok(detaches[0]!.claim !== detaches[1]!.claim);
      assert.equal(confirmedReceipt, detaches[1]!.receiptId);
      assert.equal(removed.state, "succeeded");
      assert.equal(gateway.sandboxes.get(sandboxName)?.id, target.sandboxId);
      assert.deepEqual(target.effectivePolicy, reduced);
      assert.equal(github.issuesOfTokens.length, mints);
      assert.equal(deliveryAttempts, 0);
      assert.equal(removed.reasonCode, "REPOSITORY_ACCESS_WITHDRAWN");
      assert.deepEqual(confirmedDetaches, [provider.name]);
      const remaining = effective(target.loadedPolicy).endpoints;
      assert.ok(
        remaining.every(
          (endpoint) => asRecord(endpoint?.credential_binding)?.provider !== provider.name,
        ),
      );
      // Retrying withdrawal preserves only the anonymous metadata GET and public Git reads.
      assert.deepEqual(
        metadataEndpoints()
          .map((endpoint) => endpoint?.path)
          .sort(),
        publicPaths,
      );
      assert.ok(
        metadataEndpoints().every((endpoint) => endpoint?.credential_binding === undefined),
      );
      const git = remaining.filter((endpoint) => endpoint?.host === "github.com");
      assert.deepEqual(git, publicReads.endpoints);
      assert.equal(git.length, 1);
      assert.equal(git[0]?.credential_binding, undefined);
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
        checks: "read",
        statuses: "read",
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
      assertAccess(
        rev,
        "Git read/write, read issues, read pull requests, read checks, read commit statuses, create issues, update issues, create pull requests, update pull requests, request pull request merges",
      );

      // A mismatched Sandbox policy owner would make the revision unreadable and
      // prevent the next deploy from loading the Agent's revision history.
      const rejectedId = `rev_${randomUUID()}`;
      const sandboxPolicy = { ...rev.sandboxPolicy, driverId: "other-sandbox" };
      await assert.rejects(
        state.transact((unit) =>
          unit.revisions.createRevision({
            ...rev,
            id: rejectedId,
            revision: rev.revision + 1,
            sandboxPolicy,
          }),
        ),
        {
          name: "ScopeViolationError",
          message: "The AgentRevision credential binding is inconsistent.",
        },
      );
      const savedRevisions = await state.read((view) =>
        view.revisions.listRevisions(namespaceId, id),
      );
      assert.deepEqual(
        savedRevisions.map(({ id }) => id),
        [rev.id],
      );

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
      // The validator stored issue creation, reads and pull request creation for every process.
      assert.equal(issued.permissions.pull_requests, "write");
      assert.deepEqual(
        routes
          .filter((r) => r.host === "api.github.com" && r.binary === "/**")
          .map((r) => r.path)
          .sort(),
        [
          ...repositories.map((r) => `/repos/${r.repository.toLowerCase()}/issues`),
          ...repositories.map((r) => `/repos/${r.repository.toLowerCase()}/pulls`),
          ...expectedFamilies,
          ...renderedMetadata,
        ].sort(),
      );
      assert.equal(
        routes.some((r) => r.host === "api.github.com" && r.binary !== "/**"),
        false,
      );
      // PostgreSQL admits a write subtree only from the whole workload, inside its family,
      // beside its creation route, pull request creation and its family's reads, and only
      // while every repository is Write with pull request writes.
      const writeSpec = (
        await pool.query("SELECT admitted_spec FROM occ.agent_revisions WHERE id = $1", [rev.id])
      ).rows[0].admitted_spec;
      const writeSlugs = repositories.map(({ repository }) => repository.toLowerCase());
      type StoredRule = { binary?: string; requestPolicy?: { method?: string; path?: string } };
      const storedRules = (spec: typeof writeSpec): StoredRule[][] => [
        spec.credential_deployment.bindings.find(
          (p: { bindingRef: string }) => p.bindingRef === "repository",
        ).injectionPolicy.allowedRequests,
        spec.credential_deployment.networkAccessPolicy.allowed,
      ];
      const edited = (edit: (rules: StoredRule[]) => void, spec = writeSpec) => {
        const mutated = structuredClone(spec);
        for (const rules of storedRules(mutated)) {
          edit(rules);
        }
        return mutated;
      };
      const writeSpecValid = async (edit: (rules: StoredRule[]) => void, spec = writeSpec) => {
        const { rows } = await pool.query(
          "SELECT occ.credential_deployment_is_valid($1::jsonb, $2) AS valid",
          [JSON.stringify(edited(edit, spec)), namespaceId],
        );
        return rows[0].valid as boolean;
      };
      const isRule = (rule: StoredRule, method: string, path: string) =>
        rule.requestPolicy?.method === method && rule.requestPolicy?.path === path;
      const dropRule = (rules: StoredRule[], method: string, path: string) => {
        const index = rules.findIndex((rule) => isRule(rule, method, path));
        assert.notEqual(index, -1, `${method} ${path} is stored`);
        rules.splice(index, 1);
      };
      const dropSubtree = (rules: StoredRule[], slug: string, family: "issues" | "pulls") => {
        for (const method of ["POST", "PATCH", "PUT", "DELETE"]) {
          dropRule(rules, method, `/repos/${slug}/${family}/**`);
        }
      };
      const retargetWrite = (rules: StoredRule[], method: string, path: string) => {
        const rule = rules.find((r) => isRule(r, "PUT", `/repos/${writeSlugs[0]}/pulls/**`))!;
        rule.requestPolicy = { ...rule.requestPolicy, method, path };
      };
      assert.equal(await writeSpecValid(() => {}), true);
      assert.equal(
        await writeSpecValid((rules) => dropRule(rules, "POST", `/repos/${writeSlugs[0]}/pulls`)),
        false,
        "a write subtree needs its creation route",
      );
      assert.equal(
        await writeSpecValid((rules) => {
          dropRule(rules, "POST", `/repos/${writeSlugs[0]}/pulls`);
          dropSubtree(rules, writeSlugs[0]!, "pulls");
        }),
        false,
        "an issues write subtree needs pull request creation",
      );
      assert.equal(
        await writeSpecValid((rules) =>
          dropRule(rules, "GET", `/repos/${writeSlugs[0]}/issues/**`),
        ),
        false,
        "a write subtree needs its family's reads",
      );
      assert.equal(
        await writeSpecValid((rules) => {
          dropRule(rules, "GET", `/repos/${writeSlugs[0]}/issues/**`);
          dropSubtree(rules, writeSlugs[0]!, "issues");
        }),
        true,
      );
      assert.equal(
        await writeSpecValid((rules) => {
          for (const rule of rules) {
            if (rule.requestPolicy?.path === `/repos/${writeSlugs[0]}/pulls/**`) {
              rule.binary = "/usr/local/bin/gh";
            }
          }
        }),
        false,
        "a write subtree is for the whole workload only",
      );
      for (const [method, path] of [
        ["PUT", `/repositories/${repositories[0]!.repositoryId}/pulls/**`],
        ["PUT", `/repos/${writeSlugs[0]}/contents/**`],
        ["HEAD", `/repos/${writeSlugs[0]}/pulls/**`],
        ["GET", `/repos/${writeSlugs[0]}/pulls`],
      ] as const) {
        assert.equal(
          await writeSpecValid((rules) => retargetWrite(rules, method, path)),
          false,
          `SQL must reject ${method} ${path}`,
        );
      }
      // One repository loses pull request writes: its own routes go, and both subtrees on the other must too.
      const mixedSpec = structuredClone(writeSpec);
      mixedSpec.sandbox_policy.repositoryNetworkPolicy.grants.find(
        (grant: { repository: string }) => grant.repository === writeSlugs[1],
      ).apiLimits = { pull_requests: "none" };
      const withoutSecond = (rules: StoredRule[]) => {
        dropRule(rules, "POST", `/repos/${writeSlugs[1]}/pulls`);
        dropSubtree(rules, writeSlugs[1]!, "pulls");
        dropSubtree(rules, writeSlugs[1]!, "issues");
      };
      assert.equal(await writeSpecValid(withoutSecond, mixedSpec), false);
      assert.equal(
        await writeSpecValid((rules) => {
          withoutSecond(rules);
          dropSubtree(rules, writeSlugs[0]!, "pulls");
        }, mixedSpec),
        false,
        "an issues write subtree needs pull request writes on every repository",
      );
      assert.equal(
        await writeSpecValid((rules) => {
          withoutSecond(rules);
          dropSubtree(rules, writeSlugs[0]!, "pulls");
          dropSubtree(rules, writeSlugs[0]!, "issues");
        }, mixedSpec),
        true,
      );
      // Insert a copy of the revision in a transaction that is rolled back, so the
      // trigger runs too and the Agent's history is left as it was.
      const insertsCopy = async (spec: unknown, approvalPullRequests?: string) => {
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          if (approvalPullRequests) {
            await client.query(
              `UPDATE occ.github_installations
                SET approval = jsonb_set(approval, '{permissions,pull_requests}', to_jsonb($1::text))
                WHERE client_id = $2`,
              [approvalPullRequests, clientId],
            );
          }
          await client.query(
            `INSERT INTO occ.agent_revisions
              (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
              SELECT $1,namespace_id,agent_id,revision_number+100,$3::jsonb,admitted_at,backend_id,gateway_managed_mode
              FROM occ.agent_revisions WHERE id=$2`,
            ["rev_" + randomUUID(), rev.id, JSON.stringify(spec)],
          );
        } finally {
          await client.query("ROLLBACK");
          client.release();
        }
      };
      // A revision saved before write subtrees existed, with only the exact creation routes, still inserts.
      await insertsCopy(
        edited((rules) => {
          for (const slug of writeSlugs) {
            dropSubtree(rules, slug, "pulls");
            dropSubtree(rules, slug, "issues");
          }
        }),
      );
      // After the App's pull request permission drops to read, a row with issue writes is refused:
      // by the trigger while the reads ride beside the subtree, and by the validator without them.
      const issueWrites = (withReads: boolean) =>
        edited((rules) => {
          for (const slug of writeSlugs) {
            dropSubtree(rules, slug, "pulls");
          }
          if (!withReads) {
            for (const [index, slug] of writeSlugs.entries()) {
              for (const family of ["issues", "pulls"]) {
                dropRule(rules, "GET", `/repos/${slug}/${family}/**`);
                dropRule(
                  rules,
                  "GET",
                  `/repositories/${repositories[index]!.repositoryId}/${family}/**`,
                );
              }
            }
          }
        });
      await insertsCopy(issueWrites(true));
      await assert.rejects(insertsCopy(issueWrites(true), "read"), {
        code: "23514",
        message: "Issue creation requires current approval for every repository",
      });
      await assert.rejects(insertsCopy(issueWrites(false), "read"), {
        code: "23514",
        message: /check constraint/u,
      });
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
        checks: "read",
        statuses: "read",
      });
      const staleReader = await create(options(["read", "read"]));
      assert.equal(staleReader.statusCode, 409, staleReader.body);
      const stale = await create(options(["write", "write"]));
      assert.equal(stale.statusCode, 409, stale.body);
      assert.equal(
        await state.read((v) => v.operations.findWork(repositoryRemovalWorkKey(peerRevisionId))),
        undefined,
      );
      // Removing Issues, checks, and statuses reads fences the shared reader and falls back to Git-only on new deploys.
      Reflect.deleteProperty(github.installations[0]!.permissions, "issues");
      Reflect.deleteProperty(github.installations[0]!.permissions, "checks");
      Reflect.deleteProperty(github.installations[0]!.permissions, "statuses");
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
        .credentialDeployment!.bindings.find((p) => p.bindingRef === "repository")!
        .injectionPolicy.allowedRequests.filter((r) => r.host === "api.github.com");
      assert.deepEqual(
        api.map(({ requestPolicy }) => requestPolicy?.path).sort(),
        repositories.flatMap(({ repository }) => metadataPaths(repository)).sort(),
      );
      assertAccess(active!, "Git read-only");
      assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
        metadata: "read",
        contents: "read",
      });

      // Even after the installation loses Issues read, the original version can clear the peer.
      assert.equal((await clear(version)).statusCode, 200);
      const cleared = await request("GET", peerPath);
      assert.equal(cleared.statusCode, 200);
      assert.deepEqual(cleared.json().data.repositoryAccess, empty);
      assert.equal(cleared.json().data.repositoryAssignmentVersion, undefined);

      // A discovered installation must retain Actions approval, not just the
      // Source's old token scope. Exercise review, deployment and withdrawal via HTTP.
      github.installations[0]!.permissions.actions = "read";
      const installationsPath = `/credential-clients/${clientId}/github-app/installations`;
      const actionsReview = await request("GET", installationsPath);
      assert.equal(actionsReview.statusCode, 200, actionsReview.body);
      const actionsApproval = await request("PUT", installationsPath, {
        version: actionsReview.json().data.version,
        installations: actionsReview.json().data.installations,
      });
      assert.equal(actionsApproval.statusCode, 200, actionsApproval.body);
      const actionsReader = await create((await offered())(["read", "read"]));
      assert.equal(actionsReader.statusCode, 201, actionsReader.body);
      const actionsAgentId: string = actionsReader.json().data.id;
      const actionsDeploy = await request("POST", `${base}/agents/${actionsAgentId}/deploy`, {});
      assert.equal(actionsDeploy.statusCode, 202, actionsDeploy.body);
      const actionsRevision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, actionsAgentId, actionsDeploy.json().data.id),
      );
      assert.ok(actionsRevision?.credentialDeployment);
      assertAccess(actionsRevision, "Git read-only, read Actions logs");
      assert.deepEqual(
        actionsRevision.credentialDeployment.bindings
          .find(({ bindingRef }) => bindingRef === "repository")!
          .injectionPolicy.allowedRequests.filter(({ host }) => host === "api.github.com")
          .map(({ requestPolicy }) => requestPolicy?.path)
          .sort(),
        repositories
          .flatMap(({ repository }) => [
            ...metadataPaths(repository),
            ...["runs", "jobs", "artifacts"].map(
              (resource) => `/repos/${repository.toLowerCase()}/actions/${resource}/**`,
            ),
          ])
          .sort(),
      );
      assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
        metadata: "read",
        contents: "read",
        actions: "read",
      });
      Reflect.deleteProperty(github.installations[0]!.permissions, "actions");
      const actionsLost = await request("GET", installationsPath);
      assert.equal(actionsLost.statusCode, 200, actionsLost.body);
      assert.ok(
        await state.read((view) =>
          view.operations.findWork(repositoryRemovalWorkKey(actionsRevision.id)),
        ),
      );
      await assert.rejects(
        pool.query(
          `INSERT INTO occ.agent_revisions
            (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
          SELECT $1,namespace_id,agent_id,revision_number+1,admitted_spec,admitted_at,backend_id,gateway_managed_mode
          FROM occ.agent_revisions WHERE id=$2`,
          ["rev_" + randomUUID(), actionsRevision.id],
        ),
        {
          code: "23514",
          message: "GitHub Actions reads require current approval for the repository",
        },
      );

      // Commit checks & statuses reads: exercise checks:read, statuses:read, both (deduplicated)
      // with write, SQL write-method/apiLimits rejection, and live withdrawal on revocation.
      const approveInstallations = async () => {
        const review = await request("GET", installationsPath);
        assert.equal(review.statusCode, 200, review.body);
        const approval = await request("PUT", installationsPath, {
          version: review.json().data.version,
          installations: review.json().data.installations,
        });
        assert.equal(approval.statusCode, 200, approval.body);
      };

      // 1) checks:read only -> commits/**, check-runs/**, check-suites/** on /**
      github.installations[0]!.permissions.checks = "read";
      await approveInstallations();
      const checksReader = await create((await offered())(["read", "read"]));
      assert.equal(checksReader.statusCode, 201, checksReader.body);
      const checksAgentId: string = checksReader.json().data.id;
      const checksDeploy = await request("POST", `${base}/agents/${checksAgentId}/deploy`, {});
      assert.equal(checksDeploy.statusCode, 202, checksDeploy.body);
      const checksRevision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, checksAgentId, checksDeploy.json().data.id),
      );
      assert.ok(checksRevision?.credentialDeployment);
      assertAccess(checksRevision, "Git read-only, read checks");
      const checksApi = checksRevision.credentialDeployment.bindings
        .find(({ bindingRef }) => bindingRef === "repository")!
        .injectionPolicy.allowedRequests.filter(({ host }) => host === "api.github.com");
      assert.ok(checksApi.every(({ binary }) => binary === "/**"));
      assert.deepEqual(
        checksApi.map(({ requestPolicy }) => requestPolicy?.path).sort(),
        repositories
          .flatMap(({ repository, repositoryId }) => [
            ...metadataPaths(repository),
            ...["commits", "check-runs", "check-suites"].flatMap((resource) => [
              `/repos/${repository.toLowerCase()}/${resource}/**`,
              `/repositories/${repositoryId}/${resource}/**`,
            ]),
          ])
          .sort(),
      );
      assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
        metadata: "read",
        contents: "read",
        checks: "read",
      });
      // PostgreSQL credential_deployment_is_valid rejects POST/PATCH/DELETE and apiLimits.default="none".
      const storedChecksSpec = (
        await pool.query("SELECT admitted_spec FROM occ.agent_revisions WHERE id = $1", [
          checksRevision.id,
        ])
      ).rows[0].admitted_spec;
      for (const badMethod of ["POST", "PATCH", "DELETE"] as const) {
        const mutated = structuredClone(storedChecksSpec);
        const repoPol = mutated.credential_deployment.bindings.find(
          (p: { bindingRef: string }) => p.bindingRef === "repository",
        ).injectionPolicy;
        const target = repoPol.allowedRequests.find((r: { requestPolicy?: { path?: string } }) =>
          r.requestPolicy?.path?.endsWith("/check-runs/**"),
        );
        target.requestPolicy.method = badMethod;
        const netTarget = mutated.credential_deployment.networkAccessPolicy.allowed.find(
          (r: { requestPolicy?: { path?: string } }) =>
            r.requestPolicy?.path?.endsWith("/check-runs/**"),
        );
        netTarget.requestPolicy.method = badMethod;
        const { rows } = await pool.query(
          "SELECT occ.credential_deployment_is_valid($1::jsonb, $2) AS valid",
          [JSON.stringify(mutated), namespaceId],
        );
        assert.equal(rows[0].valid, false, `SQL must reject ${badMethod} on check-runs/**`);
      }
      // The numeric form GitHub uses in pagination links is admitted for the Agent's
      // repositories only, and only for GET.
      const numericCheckRuns = `/repositories/${repositories[0]!.repositoryId}/check-runs/**`;
      const retarget = (path: string, change: { method?: string; path?: string }) => {
        const mutated = structuredClone(storedChecksSpec);
        for (const r of [
          ...mutated.credential_deployment.bindings.find(
            (p: { bindingRef: string }) => p.bindingRef === "repository",
          ).injectionPolicy.allowedRequests,
          ...mutated.credential_deployment.networkAccessPolicy.allowed,
        ]) {
          if (r.requestPolicy?.path === path) {
            Object.assign(r.requestPolicy, change);
          }
        }
        return mutated;
      };
      const validSpec = async (spec: unknown) =>
        (
          await pool.query("SELECT occ.credential_deployment_is_valid($1::jsonb, $2) AS valid", [
            JSON.stringify(spec),
            namespaceId,
          ])
        ).rows[0].valid;
      assert.equal(await validSpec(storedChecksSpec), true);
      // Change both lists. A matching network rule cannot authorize a broader credential.
      const metadataPath = `/repos/${repositories[0]!.repository.toLowerCase()}`;
      for (const change of [
        { path: `/repos/${ungranted.repository.toLowerCase()}` },
        { path: `${metadataPath}/contents` },
        { path: `${metadataPath}/comments/**` },
        { path: `${metadataPath}/comments/:comment_id/other` },
        { path: `/repos/${ungranted.repository.toLowerCase()}/collaborators/:username` },
        { path: "/repositories" },
        { path: "/search/labels" },
        { path: "/graphql" },
        { method: "HEAD" },
        { method: "PATCH" },
      ]) {
        assert.equal(
          await validSpec(retarget(metadataPath, change)),
          false,
          JSON.stringify(change),
        );
      }
      for (const badMethod of ["POST", "PATCH", "DELETE"]) {
        assert.equal(
          await validSpec(retarget(numericCheckRuns, { method: badMethod })),
          false,
          `SQL must reject ${badMethod} on ${numericCheckRuns}`,
        );
      }
      const otherCheckRuns = `/repositories/${ungranted.repositoryId}/check-runs/**`;
      const otherSpec = retarget(numericCheckRuns, { path: otherCheckRuns });
      assert.equal(await validSpec(otherSpec), false, "SQL must reject another repository's ID");
      await assert.rejects(
        pool.query(
          `INSERT INTO occ.agent_revisions
            (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
          SELECT $1,namespace_id,agent_id,revision_number+1,$3::jsonb,admitted_at,backend_id,gateway_managed_mode
          FROM occ.agent_revisions WHERE id=$2`,
          ["rev_" + randomUUID(), checksRevision.id, JSON.stringify(otherSpec)],
        ),
        {
          code: "23514",
          message: "GitHub checks and statuses reads require the verified Source repository",
        },
      );
      const mutatedNone = structuredClone(storedChecksSpec);
      mutatedNone.sandbox_policy.repositoryNetworkPolicy.grants[0].apiLimits = { default: "none" };
      assert.equal(
        (
          await pool.query("SELECT occ.credential_deployment_is_valid($1::jsonb, $2) AS valid", [
            JSON.stringify(mutatedNone),
            namespaceId,
          ])
        ).rows[0].valid,
        false,
        "SQL must reject checks reads when apiLimits.default is none",
      );
      // Revoking checks withdraws active revision and guard_github_revision_identity blocks re-insert.
      Reflect.deleteProperty(github.installations[0]!.permissions, "checks");
      const checksLost = await request("GET", installationsPath);
      assert.equal(checksLost.statusCode, 200, checksLost.body);
      assert.ok(
        await state.read((view) =>
          view.operations.findWork(repositoryRemovalWorkKey(checksRevision.id)),
        ),
      );
      await assert.rejects(
        pool.query(
          `INSERT INTO occ.agent_revisions
            (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
          SELECT $1,namespace_id,agent_id,revision_number+1,admitted_spec,admitted_at,backend_id,gateway_managed_mode
          FROM occ.agent_revisions WHERE id=$2`,
          ["rev_" + randomUUID(), checksRevision.id],
        ),
        {
          code: "23514",
          message: "GitHub checks and statuses reads require current approval for the repository",
        },
      );
      // The numeric form alone needs the same current approval.
      const numericOnlySpec = structuredClone(storedChecksSpec);
      const keepNumeric = (r: { requestPolicy?: { path?: string } }) =>
        !/^\/repos\/.+\/(commits|check-runs|check-suites)\/\*\*$/u.test(
          r.requestPolicy?.path ?? "",
        );
      for (const { injectionPolicy: p } of numericOnlySpec.credential_deployment.bindings) {
        p.allowedRequests = p.allowedRequests.filter(keepNumeric);
      }
      numericOnlySpec.credential_deployment.networkAccessPolicy.allowed =
        numericOnlySpec.credential_deployment.networkAccessPolicy.allowed.filter(keepNumeric);
      await assert.rejects(
        pool.query(
          `INSERT INTO occ.agent_revisions
            (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
          SELECT $1,namespace_id,agent_id,revision_number+1,$3::jsonb,admitted_at,backend_id,gateway_managed_mode
          FROM occ.agent_revisions WHERE id=$2`,
          ["rev_" + randomUUID(), checksRevision.id, JSON.stringify(numericOnlySpec)],
        ),
        {
          code: "23514",
          message: "GitHub checks and statuses reads require current approval for the repository",
        },
      );

      // 2) statuses:read only -> commits/** ONLY (no check-runs/** or check-suites/**)
      github.installations[0]!.permissions.statuses = "read";
      await approveInstallations();
      const statusesReader = await create((await offered())(["read", "read"]));
      assert.equal(statusesReader.statusCode, 201, statusesReader.body);
      const statusesAgentId: string = statusesReader.json().data.id;
      const statusesDeploy = await request("POST", `${base}/agents/${statusesAgentId}/deploy`, {});
      assert.equal(statusesDeploy.statusCode, 202, statusesDeploy.body);
      const statusesRevision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, statusesAgentId, statusesDeploy.json().data.id),
      );
      assert.ok(statusesRevision?.credentialDeployment);
      assertAccess(statusesRevision, "Git read-only, read commit statuses");
      assert.deepEqual(
        statusesRevision.credentialDeployment.bindings
          .find(({ bindingRef }) => bindingRef === "repository")!
          .injectionPolicy.allowedRequests.filter(({ host }) => host === "api.github.com")
          .map(({ requestPolicy }) => requestPolicy?.path)
          .sort(),
        repositories
          .flatMap(({ repository, repositoryId }) => [
            ...metadataPaths(repository),
            `/repos/${repository.toLowerCase()}/commits/**`,
            `/repositories/${repositoryId}/commits/**`,
          ])
          .sort(),
      );
      assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
        metadata: "read",
        contents: "read",
        statuses: "read",
      });
      // Tampering a statuses-only revision to inject /check-runs/** must be rejected by guard_github_revision_identity.
      const tamperedStatusSpec = structuredClone(
        (
          await pool.query("SELECT admitted_spec FROM occ.agent_revisions WHERE id = $1", [
            statusesRevision.id,
          ])
        ).rows[0].admitted_spec,
      );
      const injectedCheckRun = {
        binary: "/**",
        host: "api.github.com",
        ports: [{ from: 443, to: 443 }],
        requestPolicy: {
          type: "http",
          method: "GET",
          path: `/repos/${repositories[0]!.repository.toLowerCase()}/check-runs/**`,
        },
      };
      tamperedStatusSpec.credential_deployment.networkAccessPolicy.allowed.push(injectedCheckRun);
      tamperedStatusSpec.credential_deployment.bindings
        .find((p: { bindingRef: string }) => p.bindingRef === "repository")
        .injectionPolicy.allowedRequests.push({
          ...injectedCheckRun,
          presentation: { header: "authorization" },
        });
      await assert.rejects(
        pool.query(
          `INSERT INTO occ.agent_revisions
            (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
          SELECT $1,namespace_id,agent_id,revision_number+1,$3::jsonb,admitted_at,backend_id,gateway_managed_mode
          FROM occ.agent_revisions WHERE id=$2`,
          ["rev_" + randomUUID(), statusesRevision.id, JSON.stringify(tamperedStatusSpec)],
        ),
        {
          code: "23514",
          message:
            "GitHub checks and statuses reads require a ready Source with checks or statuses read permission",
        },
      );

      // 3) Both checks:read + statuses:read with write grant deduplicate /commits/**
      github.installations[0]!.permissions.checks = "read";
      await approveInstallations();
      const bothWriter = await create((await offered())(["write", "write"]));
      assert.equal(bothWriter.statusCode, 201, bothWriter.body);
      const bothAgentId: string = bothWriter.json().data.id;
      const bothDeploy = await request("POST", `${base}/agents/${bothAgentId}/deploy`, {});
      assert.equal(bothDeploy.statusCode, 202, bothDeploy.body);
      const bothRevision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, bothAgentId, bothDeploy.json().data.id),
      );
      assert.ok(bothRevision?.credentialDeployment);
      // PR creation alone does not permit asking GitHub to merge the PR.
      assertAccess(
        bothRevision,
        "Git read/write, read checks, read commit statuses, create pull requests",
      );
      assert.deepEqual(
        bothRevision.credentialDeployment.bindings
          .find(({ bindingRef }) => bindingRef === "repository")!
          .injectionPolicy.allowedRequests.filter(({ host }) => host === "api.github.com")
          .map(({ requestPolicy }) => `${requestPolicy?.method} ${requestPolicy?.path}`)
          .sort(),
        repositories
          .flatMap(({ repository, repositoryId }) => [
            ...metadataPaths(repository).map((path) => `GET ${path}`),
            // Without issue and pull request reads, no write subtree rides beside creation.
            `POST /repos/${repository.toLowerCase()}/pulls`,
            ...["commits", "check-runs", "check-suites"].flatMap((resource) => [
              `GET /repos/${repository.toLowerCase()}/${resource}/**`,
              `GET /repositories/${repositoryId}/${resource}/**`,
            ]),
          ])
          .sort(),
      );
      assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
        metadata: "read",
        contents: "write",
        pull_requests: "write",
        checks: "read",
        statuses: "read",
      });
      // Revoking only statuses (while keeping checks:read) withdraws active revision and
      // guard_github_revision_identity blocks re-insert for the dual-permission Source.
      Reflect.deleteProperty(github.installations[0]!.permissions, "statuses");
      const statusesOnlyLost = await request("GET", installationsPath);
      assert.equal(statusesOnlyLost.statusCode, 200, statusesOnlyLost.body);
      assert.ok(
        await state.read((view) =>
          view.operations.findWork(repositoryRemovalWorkKey(bothRevision.id)),
        ),
      );
      await assert.rejects(
        pool.query(
          `INSERT INTO occ.agent_revisions
            (id,namespace_id,agent_id,revision_number,admitted_spec,admitted_at,backend_id,gateway_managed_mode)
          SELECT $1,namespace_id,agent_id,revision_number+1,admitted_spec,admitted_at,backend_id,gateway_managed_mode
          FROM occ.agent_revisions WHERE id=$2`,
          ["rev_" + randomUUID(), bothRevision.id],
        ),
        {
          code: "23514",
          message: "GitHub checks and statuses reads require current approval for the repository",
        },
      );
      Reflect.deleteProperty(github.installations[0]!.permissions, "checks");

      // 4) The editor never shows checks or statuses, so gaining them must not make a saved
      // review stale: options fetched before the approval includes them still save and deploy.
      await approveInstallations();
      const beforeCheckStatus = await offered();
      github.installations[0]!.permissions.checks = "read";
      github.installations[0]!.permissions.statuses = "read";
      await approveInstallations();
      const savedBefore = await create(beforeCheckStatus(["read", "read"]));
      assert.equal(savedBefore.statusCode, 201, savedBefore.body);
      const promptPath = "/installation/agent-system-prompt";
      const custom = await request("PUT", promptPath, {
        template:
          "Summarize your findings.\n{{#if repository_access}}\nYou have access to these repositories. Ask before pushing.\n{{repository_access}}\n{{/if}}",
      });
      assert.equal(custom.statusCode, 200, custom.body);
      const savedBeforeDeploy = await request(
        "POST",
        `${base}/agents/${savedBefore.json().data.id}/deploy`,
        {},
      );
      assert.equal(savedBeforeDeploy.statusCode, 202, savedBeforeDeploy.body);
      const bothReader = await state.read((view) =>
        view.revisions.findRevision(
          namespaceId,
          savedBefore.json().data.id,
          savedBeforeDeploy.json().data.id,
        ),
      );
      assert.ok(bothReader?.credentialDeployment);
      // Adding statuses to checks changes the prompt even though both use the same routes.
      assert.deepEqual(
        bothReader.credentialDeployment.bindings
          .find(({ bindingRef }) => bindingRef === "repository")!
          .injectionPolicy.allowedRequests.filter(({ host }) => host === "api.github.com"),
        checksApi,
      );
      assertAccess(bothReader, "Git read-only, read checks, read commit statuses");
      assert.ok(bothReader.systemPrompt);
      assert.ok(
        bothReader.systemPrompt.addition.startsWith(
          "Summarize your findings.\nYou have access to these repositories. Ask before pushing.\n",
        ),
      );
      assert.ok(!savedBeforeDeploy.body.includes("Ask before pushing"));
      assert.deepEqual(github.issuesOfTokens.at(-1)?.permissions, {
        metadata: "read",
        contents: "read",
        checks: "read",
        statuses: "read",
      });

      // A valid, small template can exceed the delivery limit only after grant expansion.
      const oversized = await request("PUT", promptPath, {
        template: "{{repository_access}}".repeat(300),
      });
      assert.equal(oversized.statusCode, 200, oversized.body);
      const rejected = await request(
        "POST",
        base + "/agents/" + savedBefore.json().data.id + "/deploy",
        {},
      );
      assert.equal(rejected.statusCode, 400, rejected.body);
      assert.match(rejected.json().error.message, /16 KiB/);
      const reset = await request("PUT", promptPath, { template: null });
      assert.equal(reset.statusCode, 200, reset.body);
      Reflect.deleteProperty(github.installations[0]!.permissions, "checks");
      Reflect.deleteProperty(github.installations[0]!.permissions, "statuses");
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
      driver,
      instanceId,
      state,
      undefined,
      new RenewableAccessTokens(
        state,
        driver,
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
    if (mode === "token") {
      // Enroll before writing the operator's registry. Its Source ID comes from PostgreSQL custody.
      const repository = repositories[0]!;
      const enrolled = await request("POST", `${base}/credential-sources`, {
        type: "static",
        name: "Repository token",
        secret: ["github", "pat", randomUUID()].join("_"),
        config: { provider_preset: "github", repositories: `${repository.repository}:read` },
      });
      assert.equal(enrolled.statusCode, 201, enrolled.body);
      const sourceId: string = enrolled.json().data.id;
      const model = await createModel(owner);
      await writeFile(
        registryPath,
        JSON.stringify({
          version: 1,
          backendId: backend.id,
          providerInstanceId: "repository-admission-provider",
          maximumDurationSeconds: 600,
          repositories: [
            {
              ...repository,
              namespaces: [
                {
                  namespaceId,
                  profiles: ["github-repository"],
                  nativeGit: "v1",
                  permissions: { metadata: "read", contents: "write" },
                  credentialSource: sourceId,
                },
              ],
            },
          ],
        }),
        { mode: 0o644 },
      );
      const selected = await loadRuntime();
      const tokenDelivery = credentialSourceDeliveryBinding(selected);
      assert.ok(tokenDelivery);
      const tokenController = OpenClawController.forInstallation(
        controller.installation,
        {
          state,
          ...installationControllerOptions(selected),
          credentialSourceDelivery: tokenDelivery,
          namespaceLifecycleBindings: selected.namespaceLifecycleBindings,
          backends: selected.installation.backend,
        },
        selected.repositoryAdmission,
      );
      for (const capability of ["iam", "configuration", "secret", "token_service"] as const) {
        const driver = nativeController.selectedDriver(capability);
        tokenController.registerDriver(driver);
        tokenController.selectDriver(driver.capability, driver.id);
      }
      await tokenController.activateTokenServiceInstance(selectedTokenService.id, storeIdentity);
      tokenController.registerDriver(selected.computeDriver);
      tokenController.selectDriver("compute", selected.computeDriver.id);
      installSelectedSandboxDrivers(tokenController, selected);
      const tokenApp = createApp(tokenController);
      const config = await inject(
        "POST",
        `${base}/configurations`,
        {
          kind: "agent",
          values: createHarnessConfiguration("codex", "fixture"),
        },
        tokenApp,
      );
      assert.equal(config.statusCode, 201, config.body);

      const repositoryAccess = (access: "read" | "write") => ({
        defaultProfile: "github-repository",
        repositories: [{ repositoryRef: repository.repositoryRef, access }],
      });
      const created = await inject(
        "POST",
        `${base}/agents`,
        {
          name: `Configured token Agent ${randomUUID()}`,
          executionMode: "dedicated",
          configurationId: config.json().data.id,
          harnessAuth: { method: "credential_source", sourceId: model.id },
          credentialSources: [{ sourceId: model.id }],
        },
        tokenApp,
      );
      assert.equal(created.statusCode, 201, created.body);
      const agent = created.json().data;
      const agentPath = `${base}/agents/${agent.id}`;
      const denied = await inject(
        "PATCH",
        agentPath,
        { repositoryAccess: repositoryAccess("write"), configurationId: agent.configurationId },
        tokenApp,
      );
      assert.equal(denied.statusCode, 409, denied.body);
      const missingGrant = await inject(
        "PATCH",
        agentPath,
        { repositoryAccess: repositoryAccess("read"), configurationId: agent.configurationId },
        tokenApp,
      );
      assert.equal(missingGrant.statusCode, 403, missingGrant.body);
      const role = await inject(
        "POST",
        `${base}/iam/roles`,
        {
          name: "Operate one repository Source",
          permissions: [{ action: "operate", resourceKind: "credential_source" }],
        },
        tokenApp,
      );
      assert.equal(role.statusCode, 201, role.body);
      const grant = await inject(
        "POST",
        `${base}/iam/access-bindings`,
        {
          subjectKind: "identity",
          subjectId: agent.servicePrincipalId,
          roleId: role.json().data.id,
          resourceKind: "credential_source",
          resourceId: sourceId,
        },
        tokenApp,
      );
      assert.equal(grant.statusCode, 201, grant.body);
      const saved = await inject(
        "PATCH",
        agentPath,
        { repositoryAccess: repositoryAccess("read"), configurationId: agent.configurationId },
        tokenApp,
      );
      assert.equal(saved.statusCode, 200, saved.body);
      const deployed = await inject("POST", `${agentPath}/deploy`, {}, tokenApp);
      assert.equal(deployed.statusCode, 202, deployed.body);
      const revisionId: string = deployed.json().data.id;
      const revision = await state.read(({ revisions }) =>
        revisions.findRevision(namespaceId, agent.id, revisionId),
      );
      assert.deepEqual(revision?.sandboxPolicy?.repositoryNetworkPolicy?.grants, [
        { repository: repository.repository, access: "read" },
      ]);
      assert.deepEqual(revision?.systemPrompt?.addition.match(/^- .+$/gm), [
        "- fixture/repository — Git read-only",
      ]);
      const binding = revision?.credentialDeployment?.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      );
      assert.equal(binding?.sourceRef.id, sourceId);
      assert.ok(binding.injectionPolicy.allowedRequests.length > 0);
      assert.ok(
        binding.injectionPolicy.allowedRequests.every(
          (rule) =>
            rule.host === "github.com" && !JSON.stringify(rule).includes("git-receive-pack"),
        ),
      );

      // Admission records the potential copy before a Worker can claim deployment.
      assert.deepEqual(
        await state.read(({ credentialSources }) =>
          credentialSources.findRepositoryTokenCopy(namespaceId, sourceId, false),
        ),
        { namespaceId, credentialSourceId: sourceId, agentId: agent.id, revisionId },
      );
      const retirement = await inject(
        "DELETE",
        `${base}/credential-sources/${sourceId}`,
        undefined,
        tokenApp,
      );
      assert.equal(retirement.statusCode, 409, retirement.body);
      assert.match(retirement.body, /unretired_repository_source_copy/);
      return;
    }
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
      pool.query<{ id: string }>(
        `INSERT INTO occ.agent_revisions
           (id, namespace_id, agent_id, revision_number, admitted_spec, admitted_at,
            backend_id, gateway_managed_mode)
         SELECT $4, namespace_id, agent_id, revision_number + 1,
                jsonb_set(admitted_spec, $5::text[], $6::jsonb),
                admitted_at, backend_id, gateway_managed_mode
           FROM occ.agent_revisions
          WHERE namespace_id=$1 AND agent_id=$2 AND id=$3
         RETURNING id`,
        [
          namespaceId,
          revision.agentId,
          revision.id,
          `rev_${randomUUID()}`,
          field,
          JSON.stringify(value),
        ],
      );
    const repositoryPermissions = [
      ["update", "sandbox_policy", "deploy-first", /SandboxPolicy update/],
      ["read", "sandbox_policy", "deploy", /SandboxPolicy read/],
      ["manage_policy", "agent", "deploy", /Agent manage_policy/],
    ] as const;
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
        // Git selected on the Agent requires policy authority before OCC can mint
        // a token, even when the operator has not saved any network additions.
        for (const [action, kind, route, permission] of repositoryPermissions) {
          const { headers } = await namespaceMember(
            { app, pool, inject, namespaceId },
            `Git deployer without ${kind} ${action}`,
            liveDeploymentPermissions.filter(
              (grant) => grant.resourceKind !== kind || grant.action !== action,
            ),
          );
          const refused = await app.inject({
            method: "POST",
            url: `${base}/agents/${agent.id}/${route}`,
            headers,
            payload:
              route === "deploy-first"
                ? {
                    key: randomUUID(),
                    expectedConfigurationId: config.json().data.id,
                    expectedGeneration: config.json().data.generation,
                  }
                : {},
          });
          assert.equal(refused.statusCode, 403, refused.body);
          assert.match(refused.json().error.message, permission);
          assert.equal(github.issuesOfTokens.length, issueCountBeforeSave);
        }
        const denied = await app.inject({
          method: "POST",
          url: `${base}/agents/${agent.id}/deploy`,
          headers: delegateHeaders,
          payload: {},
        });
        assert.equal(denied.statusCode, 403, denied.body);
        assert.match(denied.json().error.message, /CredentialSource create/);
        assert.equal(github.issuesOfTokens.length, issueCountBeforeSave);
        const denial = await waitFor("denied deployment audit", async () => {
          const observed = await pool.query(
            `SELECT kind,outcome FROM occ.audit_events
             WHERE actor_id=$1 AND resource_id=$2 AND action='openclaw.agents.deploy'`,
            [delegateId, agent.id],
          );
          return observed.rows.length >= 1 ? observed : undefined;
        });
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
        .map((g) => githubPullRequestCreationRequest(g.repository));
      const repositoryBinding = deployedPolicy.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      );
      assert.equal(repositoryBinding?.sourceRef.id, gitSourceId);
      assert.equal(repositoryBinding?.bindingRef, "repository");
      const repositoryInjection = repositoryBinding.injectionPolicy;
      assert.deepEqual(
        deployedPolicy.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
        [...metadataRequests(grants), ...publication],
      );
      assert.deepEqual(
        repositoryInjection.allowedRequests.filter(({ host }) => host === "api.github.com"),
        [...metadataRequests(grants), ...publication].map((request) => ({
          ...request,
          presentation: { header: "authorization" },
        })),
      );
      // Every process in the Sandbox may use the Git routes: one request per path.
      // Each case grants one Read and one Write repository: two paths plus three.
      const gitRequests = repositoryInjection.allowedRequests.filter(
        ({ host }) => host === "github.com",
      );
      assert.equal(gitRequests.length, 5);
      assert.ok(gitRequests.every(({ binary }) => binary === ANY_EXECUTABLE));
      if (agents.length === 0) {
        // The obsolete repository snapshot has a valid finite deadline and the same grants;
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
        const readTarget = githubPullRequestCreationRequest(repositories[0]!.repository);
        await assert.rejects(
          () =>
            insertAlteredRevision(revision, ["credential_deployment"], {
              ...deployedPolicy,
              networkAccessPolicy: {
                allowed: [...deployedPolicy.networkAccessPolicy.allowed, readTarget],
              },
              bindings: deployedPolicy.bindings.map((binding) =>
                binding.bindingRef === "repository"
                  ? {
                      ...binding,
                      injectionPolicy: {
                        allowedRequests: [
                          ...binding.injectionPolicy.allowedRequests,
                          { ...readTarget, presentation: { header: "authorization" } },
                        ],
                      },
                    }
                  : binding,
              ),
            }),
          { code: "23514", constraint: "agent_revisions_credential_deployment" },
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
          .filter(
            (endpoint) =>
              endpoint.host === "api.github.com" && endpoint.credential_binding === undefined,
          );
        assert.deepEqual(
          metadataEndpoints,
          grants.map(({ repository }) => ({
            host: "api.github.com",
            ports: [443],
            path: `/repos/${repository}`,
            protocol: "rest",
            enforcement: "NETWORK_ENFORCEMENT_MODE_ENFORCE",
            rules: [{ allow: { method: "GET", path: `/repos/${repository}` } }],
            deny_rules: [{ method: "HEAD", path: `/repos/${repository}` }],
          })),
        );
      }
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
    assert.ok(firstRevision?.credentialDeployment);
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
    // Seed retired history before selecting Git. The next scoped deployment must
    // count this revision for numbering without using it to decide Git eligibility.
    const retiredId = await insertRetiredRevision(pool, firstId);
    // A previous installation used runtime authentication without managed credentials.
    const runtimeAuthId = `rev_${randomUUID()}`;
    await pool.query(
      `INSERT INTO occ.agent_revisions
        (id, namespace_id, agent_id, revision_number, backend_id, admitted_spec,
         gateway_managed_mode, development, admitted_at)
       SELECT $1, namespace_id, agent_id, revision_number + 2, backend_id,
         (admitted_spec - 'credential_deployment' - 'credential_sources') || jsonb_build_object(
           'harness_auth', '{"method":"runtime"}'::jsonb),
         gateway_managed_mode, development, now()
       FROM occ.agent_revisions WHERE id = $2`,
      [runtimeAuthId, firstId],
    );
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
    const newGrants = repositories.map(({ repository }, index) => ({
      repository,
      access: index === 0 ? "write" : "read",
    }));
    const active = await request("GET", agentPath);
    assert.equal(active.statusCode, 200, active.body);
    assert.equal(active.json().data.activeRevisionId, firstId);
    const live = await request("POST", `${agentPath}/deploy`, {});
    assert.equal(live.statusCode, 409, live.body);
    assert.equal(live.json().error.code, "RESOURCE_CONFLICT");
    assert.match(live.json().error.message, /select Stop Agent in Danger zone/);
    assert.equal(
      github.issuesOfTokens.length,
      issueCountBeforeSave + 1,
      "an active Agent cannot cause a mint for its newly selected Repository scope",
    );
    // Stop the active runtime-auth revision before switching to staged delivery.
    const previous = await state.transact((unit) =>
      unit.agents.compareAndSetActiveRevision(namespaceId, agentId, firstId, runtimeAuthId),
    );
    assert.equal(previous?.activeRevisionId, runtimeAuthId);
    const stopped = await request("POST", `${agentPath}/stop`);
    assert.equal(stopped.statusCode, 202, stopped.body);
    const retired = await state.transact((unit) =>
      unit.agents.compareAndClearActiveRevision(namespaceId, agentId, runtimeAuthId),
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
    assert.equal(history[1]?.id, runtimeAuthId);
    assert.equal(history[1]?.credentialDeployment, undefined);
    assert.equal(history[1]?.sandboxPolicy?.repositoryNetworkPolicy, undefined);
    const agedRevision = history[2];
    assert.ok(agedRevision && isNativeStagedRepositoryRevision(agedRevision));
    assert.ok(agedRevision.credentialDeployment);
    assert.equal(agedRevision.id, second.json().data.id);
    assert.equal(agedRevision.revision, 4);
    const metadata = await state.read((view) =>
      view.revisions.listRevisionMetadata(namespaceId, agentId),
    );
    assert.deepEqual(
      metadata.map(({ id }) => id),
      [firstId, retiredId, runtimeAuthId, agedRevision.id],
    );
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
    assert.ok(creatorSource && creatorSource.type === "github-app-installation");
    assert.deepEqual(creatorSource.scope, gitSource.scope);
    const creatorTokenSource = {
      sourceRef: { kind: "credential_source" as const, namespaceId, id: creatorGitSourceId },
      tokenServiceInstanceId: nativeController.currentTokenServiceInstanceId(),
    };
    const creatorCredential = await owner.resolveCredential(creatorTokenSource, t.signal);
    assert.ok(creatorCredential.version);
    assert.ok(creatorCredential.credential);
    assert.ok(creatorCredential.expiresAt);

    // Revoke one authority per Agent after admission. Use the same writer scope
    // so the read-only pair below must still mint its own token.
    const deniedDeployments = [];
    for (const [action, kind] of repositoryPermissions) {
      const deniedAgent = await request("POST", `${base}/agents`, {
        name: `Git authorization race ${action} ${randomUUID()}`,
        configurationId: config.json().data.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: modelSource.id },
        credentialSources: [{ sourceId: modelSource.id }],
        repositoryAccess: selected("read", "write"),
      });
      assert.equal(deniedAgent.statusCode, 201, deniedAgent.body);
      const id: string = deniedAgent.json().data.id;
      const deployed = await request("POST", `${base}/agents/${id}/deploy`, {});
      assert.equal(deployed.statusCode, 202, deployed.body);
      const { revision, policy } = await state.read(async (view) => ({
        revision: await view.revisions.findRevision(namespaceId, id, deployed.json().data.id),
        policy: await view.sandboxPolicies.find(namespaceId, id),
      }));
      assert.ok(revision && isNativeStagedRepositoryRevision(revision));
      assert.ok(policy);
      deniedDeployments.push({
        agentId: id,
        key: `agent_revision:${revision.id}:reconcile`,
        action,
        resource: { kind, namespaceId, id: kind === "agent" ? id : policy.id },
      });
    }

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
    await driver.create(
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
    // Runs only after the first Worker stops, for a deployment that waits across a cutover.
    const supersedingWorker = createControllerWorker({
      pool: new pg.Pool({ connectionString: databaseUrl }),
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

      const [firstDenial] = deniedDeployments;
      assert.ok(firstDenial);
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
        await resumeDeployment(firstDenial.key);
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
        assert.equal((await work(firstDenial.key))?.state, "claimed");
        for (const { action, resource } of deniedDeployments) {
          await writer.query(
            `INSERT INTO occ.iam_restrictions
              (id, namespace_id, action, resource_kind, resource_id, effect)
              VALUES ($1, $2, $3, $4, $5, 'deny')`,
            [`restriction-${randomUUID()}`, namespaceId, action, resource.kind, resource.id],
          );
        }
        await writer.query("COMMIT");
      } finally {
        await writer.query("ROLLBACK").finally(() => writer.release());
      }
      for (const { agentId, key, action, resource } of deniedDeployments) {
        if (key !== firstDenial.key) {
          await resumeDeployment(key);
        }
        const failure = await waitFor(`Worker refuses revoked ${action}`, async () => {
          const result = await work(key);
          return result?.state === "failed_permanent" ? result : undefined;
        });
        assert.equal(failure.reasonCode, "AUTHORIZATION_DENIED");
        assert.equal(
          (await state.read((view) => view.agents.findAgent(namespaceId, agentId)))
            ?.activeRevisionId,
          undefined,
        );
        const denied = await waitFor("Worker authorization audit", async () => {
          const result = await pool.query(
            `SELECT details->'__occAuditMetadata'->'authorization' AS authorization
             FROM occ.audit_events WHERE resource_id=$1 AND kind='authorization_denial'`,
            [agentId],
          );
          return result.rows.length ? result.rows : undefined;
        });
        assert.deepEqual(denied, [
          { authorization: { principalId: principal.id, action, resource } },
        ]);
      }
      assert.equal(prepare.mock.callCount(), 0);
      assert.equal(activate.mock.callCount(), 0);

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

      // Both live apply paths must preserve Git routes derived at deployment.
      // In particular, a refused save-and-apply must not clear the saved model rule.
      const network = await request("GET", existingPolicyPath);
      assert.equal(network.statusCode, 200, network.body);
      const { configuration, policy: savedPolicy } = network.json().data;
      assert.equal(configuration.actions.save.available, true);
      assert.equal(configuration.actions.apply.available, false);
      for (const change of [{}, { additions: [] }]) {
        const applied = await request("POST", `${existingPolicyPath}/apply`, {
          revisionId: agedRevision.id,
          expectedVersion: savedPolicy.version,
          ...change,
        });
        assert.equal(applied.statusCode, 409, applied.body);
        assert.equal(applied.json().error.code, "RESOURCE_CONFLICT");
      }
      const unchanged = await request("GET", existingPolicyPath);
      assert.equal(unchanged.statusCode, 200, unchanged.body);
      assert.deepEqual(unchanged.json().data.policy, savedPolicy);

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

      // Issue 9033: a maintenance tick of a replaced Repository revision is still queued when
      // its successor activates. The staged authority check can never pass for it again, so the
      // Worker must end it as superseded. A retry would keep a Source that only the replaced
      // revision used undeletable until the attempt budget ends.
      const unusedTemplate = await request("POST", "/connection-templates", {
        namespaceId,
        displayName: `Replaced revision only ${randomUUID()}`,
        mode: "static",
        destinations: [{ host: "api.github.com", port: 443, path: "/user", methods: ["GET"] }],
      });
      assert.equal(unusedTemplate.statusCode, 201, unusedTemplate.body);
      const unusedSource = await request("POST", `${base}/credential-sources`, {
        name: `Replaced revision only ${randomUUID()}`,
        type: "static",
        connectionTemplateId: unusedTemplate.json().data.id,
        secret: randomUUID(),
      });
      assert.equal(unusedSource.statusCode, 201, unusedSource.body);
      const unusedSourceId: string = unusedSource.json().data.id;
      const replacedAgent = await request("POST", `${base}/agents`, {
        name: `Replaced Git maintenance ${randomUUID()}`,
        configurationId: config.json().data.id,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: modelSource.id },
        credentialSources: [
          { sourceId: modelSource.id },
          { sourceId: unusedSourceId, environment: "REPLACED_REVISION_TOKEN" },
        ],
        repositoryAccess: selected("read", "write"),
      });
      assert.equal(replacedAgent.statusCode, 201, replacedAgent.body);
      const replacedAgentId: string = replacedAgent.json().data.id;
      const replacedAgentPath = `${base}/agents/${replacedAgentId}`;
      const replacedAgentState = () =>
        state.read((view) => view.agents.findAgent(namespaceId, replacedAgentId));
      const replacedDeploy = await request("POST", `${replacedAgentPath}/deploy`, {});
      assert.equal(replacedDeploy.statusCode, 202, replacedDeploy.body);
      const replacedRevision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, replacedAgentId, replacedDeploy.json().data.id),
      );
      assert.ok(replacedRevision && isNativeStagedRepositoryRevision(replacedRevision));
      await succeed(`agent_revision:${replacedRevision.id}:reconcile`);
      assert.equal((await replacedAgentState())?.activeRevisionId, replacedRevision.id);
      // Hold the tick that activation queued, as a busy Worker would, until after the cutover.
      const heldMaintenance = await pool.query<{ idempotency_key: string }>(
        `UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour'
         WHERE namespace_id=$1 AND revision_id=$2 AND starts_with(idempotency_key, $3) AND state='queued'
         RETURNING idempotency_key`,
        [namespaceId, replacedRevision.id, `agent_revision:${replacedRevision.id}:maintenance:`],
      );
      assert.equal(heldMaintenance.rowCount, 1);
      const heldMaintenanceKey = heldMaintenance.rows[0]!.idempotency_key;

      const withoutUnusedSource = await request("PATCH", replacedAgentPath, {
        configurationId: config.json().data.id,
        credentialSources: [{ sourceId: modelSource.id }],
      });
      assert.equal(withoutUnusedSource.statusCode, 200, withoutUnusedSource.body);
      const replacedStop = await request("POST", `${replacedAgentPath}/stop`);
      assert.equal(replacedStop.statusCode, 202, replacedStop.body);
      await waitFor("the Worker to stop the first Repository revision", async () => {
        const agent = await replacedAgentState();
        return agent?.desiredRuntimeState === "stopped" && agent.activeRevisionId === undefined
          ? agent
          : undefined;
      });
      const successorDeploy = await request("POST", `${replacedAgentPath}/deploy`, {});
      assert.equal(successorDeploy.statusCode, 202, successorDeploy.body);
      const successorId: string = successorDeploy.json().data.id;
      const successorRevision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, replacedAgentId, successorId),
      );
      assert.ok(successorRevision && isNativeStagedRepositoryRevision(successorRevision));
      await succeed(`agent_revision:${successorId}:reconcile`);
      assert.equal((await replacedAgentState())?.activeRevisionId, successorId);

      // The held tick is still open, so the Source stays referenced through the old revision.
      assert.equal((await work(heldMaintenanceKey))?.state, "queued");
      const heldDeletion = await request("DELETE", `${base}/credential-sources/${unusedSourceId}`);
      assert.equal(heldDeletion.statusCode, 409, heldDeletion.body);
      const stopsBeforeStaleTick = stop.mock.callCount();
      await resumeDeployment(heldMaintenanceKey);
      const staleTick = await succeed(heldMaintenanceKey);
      assert.equal(staleTick.reasonCode, "REVISION_SUPERSEDED");
      // Supersession queues retirement of the old runtime. That work holds the Source until
      // the Worker confirms the stop, then nothing of the replaced revision refers to it.
      await waitFor("the replaced revision's work to settle", async () => {
        const open = await pool.query(
          `SELECT 1 FROM occ.controller_work
           WHERE namespace_id=$1 AND revision_id=$2 AND state IN ('queued', 'claimed')`,
          [namespaceId, replacedRevision.id],
        );
        return open.rowCount === 0 || undefined;
      });
      const deletedUnusedSource = await request(
        "DELETE",
        `${base}/credential-sources/${unusedSourceId}`,
      );
      assert.equal(deletedUnusedSource.statusCode, 204, deletedUnusedSource.body);
      // The successor keeps serving: retirement stops only the replaced revision.
      const serving = await replacedAgentState();
      assert.equal(serving?.activeRevisionId, successorId);
      assert.equal(serving?.desiredRuntimeState, "running");
      const retirementStops = stop.mock.calls
        .slice(stopsBeforeStaleTick)
        .map(({ arguments: [stopped] }) => stopped.id);
      assert.ok(retirementStops.length > 0);
      assert.ok(retirementStops.every((stopped) => stopped === replacedRevision.id));
      // The audit trail names the active revision that replaced the stale one.
      const superseded = await pool.query(
        `SELECT details->>'activeRevisionId' AS active_revision_id FROM occ.audit_events
         WHERE resource_id=$1 AND action='openclaw.agents.lifecycle.supersede'`,
        [replacedRevision.id],
      );
      assert.deepEqual(superseded.rows, [{ active_revision_id: successorId }]);

      // The same holds for a deployment that still waits when a newer revision activates, as
      // after a retry backoff: it ends as superseded, not as an unavailable dependency.
      const waitingStop = await request("POST", `${replacedAgentPath}/stop`);
      assert.equal(waitingStop.statusCode, 202, waitingStop.body);
      await waitFor("the Worker to stop the successor", async () => {
        const agent = await replacedAgentState();
        return agent?.desiredRuntimeState === "stopped" && agent.activeRevisionId === undefined
          ? agent
          : undefined;
      });
      await worker.stop();
      const waitingDeploy = await request("POST", `${replacedAgentPath}/deploy`, {});
      assert.equal(waitingDeploy.statusCode, 202, waitingDeploy.body);
      const waitingKey = `agent_revision:${waitingDeploy.json().data.id}:reconcile`;
      const heldDeployment = await pool.query(
        `UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour'
         WHERE namespace_id=$1 AND idempotency_key=$2 AND state='queued'`,
        [namespaceId, waitingKey],
      );
      assert.equal(heldDeployment.rowCount, 1);
      const newestDeploy = await request("POST", `${replacedAgentPath}/deploy`, {});
      assert.equal(newestDeploy.statusCode, 202, newestDeploy.body);
      const newestId: string = newestDeploy.json().data.id;
      await supersedingWorker.start();
      await succeed(`agent_revision:${newestId}:reconcile`);
      assert.equal((await replacedAgentState())?.activeRevisionId, newestId);
      await resumeDeployment(waitingKey);
      assert.equal((await succeed(waitingKey)).reasonCode, "REVISION_SUPERSEDED");
      assert.equal((await replacedAgentState())?.activeRevisionId, newestId);
    } finally {
      permitCreatorPrepare.resolve();
      await worker.stop();
      await supersedingWorker.stop();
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
    const signerBefore = await driver.withValue(signerStorage, async (value) => value);
    const receiptBefore = await driver.withValue(sourceStorage, async (value) => JSON.parse(value));
    await driver.update(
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
    const readReceipt = () => driver.withValue(sourceStorage, async (value) => JSON.parse(value));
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
      await driver.withValue(signerStorage, async (value) => value === signerBefore),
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
    await driver.update(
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
    const readsBeforeServing = target.policyReads;
    target.serving = true;
    await waitFor(
      "two maintenance sweeps to recheck the invalid Repository policy",
      () => target.policyReads >= readsBeforeServing + 2 || undefined,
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
        await driver.update(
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
    assert.ok((await driver.withValue(signerStorage, async (value) => value)) === signerBefore);

    async function rotationAudit(requestId: unknown, count: number) {
      assert.equal(typeof requestId, "string");
      return waitFor("rotation records for this request", async () => {
        const rows = (
          await pool.query(
            `SELECT outcome, details->'__occAuditMetadata'->>'reasonCode' AS reason
           FROM occ.audit_events WHERE resource_id=$1 AND action='openclaw.credential_sources.rotate'
             AND details->'__occAuditMetadata'->>'requestId'=$2
           ORDER BY outcome DESC`,
            [gitSource.id, requestId],
          )
        ).rows;
        return rows.length >= count ? rows : undefined;
      });
    }

    // A direct mint commits before delivery fails, so its requester owns the mutation audit.
    failNextDelivery = true;
    const interrupted = await inject("POST", renewalPath, undefined, resumedAPI);
    assert.equal(interrupted.statusCode, 503, interrupted.body);
    assert.deepEqual(await rotationAudit(interrupted.headers["x-request-id"], 2), [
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
    assert.deepEqual(await rotationAudit(joinedFailure.headers["x-request-id"], 1), [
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
        instance_id: randomUUID(),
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
        [MANAGED_POLICY_BASELINE]: openShellPolicyBaselineDigest(writeBaseline),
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
    const scopedPublication = [githubPullRequestCreationRequest(secondRepository.repository)];
    assert.deepEqual(
      scopedPolicy.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
      [...metadataRequests(repositories), ...scopedPublication],
    );
    assert.deepEqual(
      scopedBinding.injectionPolicy.allowedRequests.filter(({ host }) => host === "api.github.com"),
      [...metadataRequests(repositories), ...scopedPublication].map((request) => ({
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
    const gitRoutes = git.injectionPolicy;
    assert.ok(gitRoutes.allowedRequests.every(({ binary }) => binary !== "/usr/local/bin/node"));
    assert.deepEqual(
      gitRoutes.allowedRequests.filter(({ host }) => host === "github.com"),
      policy.networkAccessPolicy.allowed
        .filter(({ host }) => host === "github.com")
        .map((request) => ({ ...request, presentation: { header: "authorization" } })),
    );
    assert.deepEqual(
      gitRoutes.allowedRequests.filter(({ host }) => host === "api.github.com"),
      // A configured registry admits metadata without issue or pull request reads.
      [...metadataRequests([secondRepository]), ...scopedPublication].map((request) => ({
        ...request,
        presentation: { header: "authorization" },
      })),
    );
    assert.deepEqual(
      policy.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
      [...metadataRequests([secondRepository]), ...scopedPublication],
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
    const limitedRequests = limitedGit.injectionPolicy.allowedRequests;
    assert.ok(
      limitedRequests.some(
        ({ host, requestPolicy }) =>
          host === "github.com" &&
          requestPolicy?.method === "POST" &&
          requestPolicy.path === `/${secondRepository.repository}.git/git-receive-pack`,
      ),
    );
    assert.deepEqual(
      limitedRequests.filter(({ host }) => host === "api.github.com"),
      metadataRequests(fullRepositoryPolicy.grants).map((request) => ({
        ...request,
        presentation: { header: "authorization" },
      })),
    );
    assert.deepEqual(
      limitedPolicy.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
      metadataRequests(fullRepositoryPolicy.grants),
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
    const readerTokenIndex = github.issuesOfTokens.at(-1)?.index;
    // Queued deployment work protects the Source even before the first activation.
    async function sweepReaders(expectedStatus: 200 | 404) {
      // PostgreSQL now() can be a fraction of a millisecond ahead of the sweep's cutoff.
      const reserved = await pool.query(
        "UPDATE occ.credential_sources SET git_cleanup_after='epoch' WHERE id=$1 AND git_cleanup_after IS NOT NULL",
        [readers[0]],
      );
      assert.equal(reserved.rowCount, 1);
      await nativeController.cleanupDeploymentSources();
      const response = await request("GET", `${base}/credential-sources/${readers[0]}`);
      assert.equal(response.statusCode, expectedStatus, response.body);
      const token = github.tokenState().find(({ index }) => index === readerTokenIndex);
      assert.equal(token?.revoked, expectedStatus === 404);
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

    const installation = {
      ...buildSandboxInstallation(),
      iam: defaultUsersIAM(),
      sandboxNetworkPolicyCeiling: [],
      repositoryNetworkPolicyCeiling: [{ repository: "org-a/app", access: "read" as const }],
      runtime: { nativeWorkerSupport: "custom-image" },
    };
    installation.drivers.compute.configuration.images = {
      ...installation.drivers.compute.configuration.images,
      gateway: fixtureRelease.gateway,
      agent: fixtureRelease.agent,
    };
    const sandboxConfiguration = installation.drivers.sandbox.configuration;

    sandboxConfiguration.kubernetes.sandboxDataMount.mountPath = "/sandbox/oce/workspace";
    sandboxConfiguration.policy.networkPolicies[0]!.endpoints[0]!.host = "baseline.example.test";
    Object.assign(installation.drivers, {
      credential_proxy: { id: "openshell-repository-delivery", implementation: "openshell" },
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
        ...installationControllerOptions(runtime),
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
    await seedTokenServiceStoreIdentity(pool, driver, controller.installation.id);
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
        driver,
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

    // Delegate executable access through the saved owner; restarting with a seed cannot
    // replace the fixture's ceiling. Repository scope below remains separately configured.
    const ceiling = await controller.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    await controller.updateInstallationSandboxNetworkPolicyCeiling(
      principal.id,
      ceiling.version,
      installation.sandboxNetworkPolicyCeiling,
    );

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
          ...installationControllerOptions(ceilingRuntime),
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
    // The first refusal starts the wait. Check this Source before forcing rotation,
    // since a forced refusal would suppress its next scheduled failure report.
    assert.ok(tightened.owner instanceof OCCTokenServiceDriver);
    const maintenance = await tightened.owner.maintainGitSources(100);
    assert.equal(maintenance.failed, true);
    assert.ok(maintenance.failures.some(({ id }) => id === sharedSourceId));
    await assert.rejects(
      () => tightened.owner.forceRefresh(sharedSourceInstance, t.signal),
      /scope is no longer approved/,
    );
    const waiting = await tightened.owner.maintainGitSources(100);
    assert.ok(!waiting.failures.some(({ id }) => id === sharedSourceId));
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
    assert.ok(cleanSource && cleanSource.type === "github-app-installation");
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
    // The metadata exemption cannot authorize an ordinary addition to the same destination.
    const denied = await tightened.request("PUT", networking, {
      expectedVersion: current.json().data.policy.version,
      additions: [{ id: "github", host: "api.github.com", ports: [{ from: 443, to: 443 }] }],
    });
    assert.equal(denied.statusCode, 409, denied.body);
    assert.equal(denied.json().error.details[0].code, "OUTSIDE_CEILING");
    assert.deepEqual(
      (await tightened.request("GET", networking)).json().data.policy,
      current.json().data.policy,
    );
    const bindDirect = async (path: string) => {
      const template = await tightened.request("POST", "/connection-templates", {
        namespaceId,
        displayName: `Direct GET ${path}`,
        mode: "static",
        destinations: [{ host: "api.github.com", port: 443, path, methods: ["GET"] }],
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
    const apiGet = (path: string) => ({
      binary: ANY_EXECUTABLE,
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: { type: "http", method: "GET", path },
    });
    // The direct credential is disjoint from the repository metadata routes.
    const directGet = apiGet("/user");
    assert.deepEqual(
      admitted.networkAccessPolicy.allowed.filter(({ host }) => host === "api.github.com"),
      [apiGet("/repos/org-b/app"), directGet, ...metadataPaths("org-b/app").slice(1).map(apiGet)],
    );
    const direct = admitted.bindings.find(({ consumer }) => consumer.kind === "credential_source");
    assert.deepEqual(direct?.injectionPolicy.allowedRequests, [
      { ...directGet, presentation: { header: "authorization" } },
    ]);
    assert.equal(
      secondRevisions[0]!.credentialDeployment?.bindings.find(
        ({ consumer }) => consumer.kind === "repository",
      )?.sourceRef.id,
      cleanSourceId,
    );
  },
);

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
    // Only the new deployment adds Actions read; historical Sources keep their saved scope.
    const deploymentPermissions = { ...withheldPrPermissions, actions: "read" } as const;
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
      additionalPermissions: [sqlNarrowedPermissions, withheldPrPermissions, deploymentPermissions],
    });
    const apiOrigin = await listen(t, createServer(tls, github.handleRequest));

    const installation = {
      ...buildSandboxInstallation(),
      iam: defaultUsersIAM(),
      sandboxNetworkPolicyCeiling: [],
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
    sandboxConfiguration.policy.networkPolicies[0]!.endpoints[0]!.host = "baseline.example.test";
    Object.assign(installation.drivers, {
      credential_proxy: { id: "openshell-repository-delivery", implementation: "openshell" },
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
        ...installationControllerOptions(runtime),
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
    // The first API bootstrap saved an empty ceiling. A later startup seed cannot
    // authorize this model route; save the administrator's delegation explicitly.
    const ceiling = await nativeController.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    await nativeController.updateInstallationSandboxNetworkPolicyCeiling(
      principal.id,
      ceiling.version,
      installation.sandboxNetworkPolicyCeiling,
    );
    await seedTokenServiceStoreIdentity(pool, driver, controller.installation.id);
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
    await driver.create(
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
    const renewalDelivered = await driver.withValue(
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
    await driver.create(preChangeStorage, JSON.stringify(preChangeReceipt));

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
    assert.deepEqual(github.issuesOfTokens[3]!.permissions, deploymentPermissions);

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
    assert.deepEqual(persistedReplacement.rows[0]?.permissions, deploymentPermissions);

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
    assert.deepEqual(github.issuesOfTokens[4]!.permissions, deploymentPermissions);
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
    const beforeDue = await driver.withValue(replacementStorage, async (value) =>
      JSON.parse(value),
    );
    // An OpenShell installation ignores a longer lead left by a prior delivery selection.
    const now = Date.now();
    await clock.advance(now - clock.wallNow());
    await driver.update(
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
    assert.deepEqual(github.issuesOfTokens[5]!.permissions, deploymentPermissions);
    const dueResolved = await owner.resolveCredential(replacementInstance, t.signal);
    assert.notEqual(dueResolved.version, forcedResolved.version);
    assert.notEqual(dueResolved.credential, forcedResolved.credential);
    assert.deepEqual(
      await driver.withValue(preChangeStorage, async (value) => JSON.parse(value)),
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
    await driver.create(boundStorage, JSON.stringify(boundReceipt));
    const boundRevisionId = `rev_${randomUUID()}`;
    const historicalRevision: AgentRevision = JSON.parse(
      JSON.stringify(revisions[0])
        .replaceAll(revisions[0]!.id, boundRevisionId)
        .replaceAll(replacementSourceId, boundSourceId),
    );
    assert.ok(historicalRevision.credentialDeployment && historicalRevision.sandboxPolicy);
    // This Source predates Actions admission and has no Actions permission. The
    // modern revision copied above must not lend its later API or storage grants
    // to this historical fixture; retain its Git/PR scope and renewal assertions.
    const withoutActions = ({ host, requestPolicy }: DeploymentRequestMatch) =>
      !GITHUB_ACTIONS_DOWNLOAD_HOSTS.has(host) &&
      !(
        host === "api.github.com" &&
        requestPolicy?.path.startsWith(`/repos/${fixtureRepository}/actions/`)
      );
    const historicalDeployment = historicalRevision.credentialDeployment;
    const { deploymentGrants, ...historicalSandbox } = historicalRevision.sandboxPolicy;
    const retainedGrants = deploymentGrants?.filter(
      ({ host }) => !GITHUB_ACTIONS_DOWNLOAD_HOSTS.has(host),
    );
    const boundRevision = await state.transact((unit) =>
      unit.revisions.createRevision({
        ...historicalRevision,
        sandboxPolicy: {
          ...historicalSandbox,
          ...(retainedGrants?.length ? { deploymentGrants: retainedGrants } : {}),
        },
        credentialDeployment: {
          ...historicalDeployment,
          networkAccessPolicy: {
            allowed: historicalDeployment.networkAccessPolicy.allowed.filter(withoutActions),
          },
          bindings: historicalDeployment.bindings.map((binding) => ({
            ...binding,
            injectionPolicy: {
              allowedRequests: binding.injectionPolicy.allowedRequests.filter(withoutActions),
            },
          })),
        },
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
    // Maintenance rechecks scope on each scan but reports a withdrawn grant once per wait.
    const scan = await owner.maintainGitSources(100);
    assert.equal(scan.failed, true);
    assert.ok(scan.failures.some(({ id }) => id === boundSourceId));
    const waiting = await owner.maintainGitSources(100);
    assert.ok(!waiting.failures.some(({ id }) => id === boundSourceId));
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
      await driver.withValue(boundStorage, async (value) => JSON.parse(value)),
      boundReceipt,
    );
  },
);

interface ActionsAdmissionCase {
  readonly name: string;
  readonly sandbox: "openshell" | "box";
  readonly disablePublicGit?: boolean;
  readonly allowActionsDownloads?: boolean;
  readonly recovery: boolean;
  readonly legacyInventory?: boolean;
}

// Each Installation keeps one Credential Proxy selection. Configuration variants
// therefore need separate disposable databases, not a live selection override.
const actionsAdmissionCases: readonly ActionsAdmissionCase[] = [
  {
    name: "OpenShell exact-grant recovery after wildcard upgrade",
    sandbox: "openshell",
    recovery: true,
    legacyInventory: true,
  },
  {
    name: "Strands Box exact-grant recovery after wildcard upgrade",
    sandbox: "box",
    recovery: true,
    legacyInventory: true,
  },
  { name: "OpenShell admission and saved-policy recovery", sandbox: "openshell", recovery: true },
  {
    name: "Strands Box default admission and saved-policy recovery",
    sandbox: "box",
    recovery: true,
  },
  {
    name: "OpenShell without public Git",
    sandbox: "openshell",
    disablePublicGit: true,
    recovery: true,
  },
  {
    name: "Strands Box admission opt-out",
    sandbox: "box",
    allowActionsDownloads: false,
    recovery: false,
  },
  {
    name: "Strands Box without public Git",
    sandbox: "box",
    disablePublicGit: true,
    recovery: false,
  },
];

for (const scenario of actionsAdmissionCases) {
  test(
    `GitHub Actions deployment grants: ${scenario.name}`,
    {
      skip:
        databaseUrl && caseDatabasesAvailable
          ? false
          : "Requires prepared per-case PostgreSQL ownership.",
    },
    async (t) => {
      const caseDatabaseUrl = await prepareCaseDatabase(t, {
        lane: "postgres-platform",
        testFile: import.meta.url,
      });
      assert.ok(caseDatabaseUrl);
      const { controller, createApp, inject, principal, state, pool } =
        await createPostgresAgentApp(t, {
          bootstrapDatabaseUrl: caseDatabaseUrl,
          label: "actions-downloads-egress-postgres",
          authSecret: "actions-downloads-egress-postgres-test-secret",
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
        name: `Actions Downloads ${randomUUID()}`,
      });
      assert.equal(createdNamespace.statusCode, 201, createdNamespace.body);
      const namespaceId: string = createdNamespace.json().data.id;
      await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
      const base = `/namespaces/${namespaceId}`;
      const k8sNamespace = kubernetesNamespaceName(namespaceId);

      const { core, driver } = useInstallationSecretDriver(controller);
      await seedTokenServiceStoreIdentity(pool, driver, controller.installation.id);
      core.addNamespace(namespaceId);
      const nsObject = core.namespaces.get(k8sNamespace);
      assert.ok(nsObject);
      Object.assign(nsObject, { apiVersion: "v1", kind: "Namespace" });

      const actionsPermissions = {
        metadata: "read",
        contents: "read",
        actions: "read",
      };
      const registryPath = join(
        await temporaryDirectory(t, "occ-actions-downloads-registry-"),
        "registry.json",
      );
      const backend = {
        id: "actions-downloads-github",
        type: "github" as const,
        configuration: { registryPath },
        drivers: { repo: "actions-downloads-policy" },
      };
      await writeFile(
        registryPath,
        JSON.stringify({
          version: 1,
          backendId: backend.id,
          providerInstanceId: "actions-downloads-provider",
          appId: fixtureAppId,
          githubInstallationId: fixtureInstallationId,
          maximumDurationSeconds: 600,
          repositories: [
            {
              repositoryRef: "app",
              repositoryId: fixtureRepositoryId,
              repository: fixtureRepository,
              namespaces: [
                {
                  namespaceId,
                  profiles: ["github-repository"],
                  nativeGit: "v1",
                  permissions: actionsPermissions,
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
        expectedRepositoryIds: [fixtureRepositoryId],
        additionalPermissions: [actionsPermissions, { metadata: "read", contents: "read" }],
      });
      const apiOrigin = await listen(t, createServer(tls, github.handleRequest));

      const openShellGateway = workspaceGatewayClient([
        {
          id: "actions-workspace",
          name: k8sNamespace,
          labels: {
            "app.kubernetes.io/managed-by": "openclaw-enterprise",
            "openclaw.dev/namespace-id": namespaceId,
          },
        },
      ]);
      const baseInstallation = buildSandboxInstallation();
      const computeConfig = baseInstallation.drivers.compute.configuration;
      computeConfig.images = {
        ...computeConfig.images,
        gateway: fixtureRelease.gateway,
        agent: fixtureRelease.agent,
      };
      Reflect.deleteProperty(computeConfig.network, "gatewayClients");
      Object.assign(computeConfig.network, { pluginStatusProxySourceCidrs: ["127.0.0.1/32"] });
      Object.assign(computeConfig, {
        gatewayRouting: {
          hostname: "agents.example.test",
          gatewayName: "gateways",
          gatewayNamespace: "occ-system",
          envoyNamespace: "envoy",
        },
      });

      // 1) OpenShell: default-on with actions:read (ZERO Azure hosts in sandboxNetworkPolicyCeiling) + explicit opt-out.
      const storageHosts = scenario.legacyInventory
        ? [
            "results-receiver.actions.githubusercontent.com",
            ...[
              [0, 19],
              [30, 49],
              [100, 199],
            ].flatMap(([first, last]) =>
              Array.from(
                { length: last! - first! + 1 },
                (_, index) => `productionresultssa${first! + index}.blob.core.windows.net`,
              ),
            ),
          ]
        : [...GITHUB_ACTIONS_DOWNLOAD_HOSTS];
      const downloadHosts = new Set(storageHosts);
      const expectedGrantCount = storageHosts.length;
      // Seed the exact declaration shipped before wildcard support through real admission and persistence.
      // Worker recovery below uses current GitHub authority and must retain these saved exact routes.
      const admissionOptions = (runtime: Parameters<typeof installationControllerOptions>[0]) => {
        const options = installationControllerOptions(runtime);
        if (!scenario.legacyInventory) {
          return options;
        }
        const admit = options.repositoryCredentialAdmission!;
        const supports = options.supportsCredentialDeployment!;
        return {
          ...options,
          // Replay the historical admission input. The earlier controller
          // qualified credentials before it assembled an Agent revision.
          // Today's controller must refuse this 141-host policy for new
          // deployments. The recovery check below uses the persisted grants.
          supportsCredentialDeployment: (input: Parameters<typeof supports>[0]) => {
            if (scenario.sandbox !== "openshell" || !input.deploymentGrants?.length) {
              return supports(input);
            }
            const { revision: _laterInput, ...prior } = input;
            return supports(prior);
          },
          repositoryCredentialAdmission: (input: Parameters<typeof admit>[0]) => {
            const result = admit(input);
            const first = result?.deploymentNetworkGrants?.[0];
            return result && first
              ? {
                  ...result,
                  repositoryAccess: result.repositoryAccess.map(({ repository, access }) => ({
                    repository,
                    access,
                    operations: [],
                  })),
                  credentialRequests: result.credentialRequests.filter(
                    ({ host }) => host !== "api.github.com",
                  ),
                  deploymentNetworkGrants: storageHosts.map((host, index) => ({
                    ...first,
                    host,
                    id: `github-actions-download-${index}`,
                  })),
                }
              : result;
          },
        };
      };

      const assertActionsApi = (revision: Readonly<AgentRevision>, enabled: boolean) => {
        assert.deepEqual(revision.systemPrompt?.addition.match(/^- .+$/gm), [
          enabled
            ? "- fixture/repository — Git read-only, read Actions logs"
            : "- fixture/repository — Git read-only",
        ]);
        const requests = revision
          .credentialDeployment!.bindings.filter(({ bindingRef }) => bindingRef === "repository")
          .flatMap(({ injectionPolicy }) => injectionPolicy.allowedRequests)
          .filter(
            ({ host, requestPolicy }) =>
              host === "api.github.com" &&
              !metadataPaths(fixtureRepository).includes(requestPolicy?.path ?? ""),
          );
        assert.deepEqual(
          requests,
          enabled
            ? ["runs", "jobs", "artifacts"].map((resource) => ({
                binary: scenario.sandbox === "box" ? ANY_EXECUTABLE : "/usr/local/bin/gh",
                host: "api.github.com",
                ports: [{ from: 443, to: 443 }],
                requestPolicy: {
                  type: "http",
                  method: "GET",
                  path: `/repos/${fixtureRepository}/actions/${resource}/**`,
                },
                presentation: { header: "authorization" },
              }))
            : [],
          "real deployment persists only the eligible repository's read-only Actions API families",
        );
      };

      const insert = async (revisionId: string, spec: unknown) => {
        const db = await pool.connect();
        try {
          await db.query("BEGIN");
          const inserted = await db.query(
            `INSERT INTO occ.agent_revisions
                (id, namespace_id, agent_id, revision_number, admitted_spec,
                 admitted_at, backend_id, gateway_managed_mode)
               SELECT $1, namespace_id, agent_id, revision_number + 1, $3::jsonb,
                      admitted_at, backend_id, gateway_managed_mode
               FROM occ.agent_revisions WHERE id = $2`,
            ["rev_" + randomUUID(), revisionId, JSON.stringify(spec)],
          );
          assert.equal(inserted.rowCount, 1);
          await db.query("SET CONSTRAINTS ALL IMMEDIATE");
        } finally {
          await db.query("ROLLBACK");
          db.release();
        }
      };
      const assertActionsPersistence = async (revision: Readonly<AgentRevision>) => {
        const stored = await pool.query(
          "SELECT admitted_spec FROM occ.agent_revisions WHERE id = $1",
          [revision.id],
        );
        const original = stored.rows[0].admitted_spec;
        const shapeIsValid = async (spec: unknown) =>
          (
            await pool.query("SELECT occ.credential_deployment_is_valid($1::jsonb, $2) AS valid", [
              JSON.stringify(spec),
              namespaceId,
            ])
          ).rows[0].valid;
        await insert(revision.id, original);
        // Integration grants require an explicit executable, including the whole-Agent grant.
        for (const change of ["extra-subject", "missing-binary"]) {
          const spec = structuredClone(original);
          const grant = spec.sandbox_policy.deploymentGrants[0];
          if (change === "extra-subject") {
            grant.subject = "agent";
          } else {
            delete grant.binary;
          }
          await assert.rejects(insert(revision.id, spec), {
            code: "23514",
            constraint: "agent_revisions_deployment_network_grants_valid",
          });
        }
        // Change both copies of a request so membership checks cannot mask the
        // repository boundary or GET-only invariant being exercised.
        for (const change of ["repository", "method"] as const) {
          const spec = structuredClone(original);
          const rules = [
            ...spec.credential_deployment.networkAccessPolicy.allowed,
            ...spec.credential_deployment.bindings.flatMap(
              (binding: {
                injectionPolicy: {
                  allowedRequests: { requestPolicy?: { method: string; path: string } }[];
                };
              }) => binding.injectionPolicy.allowedRequests,
            ),
          ];
          for (const rule of rules) {
            if (rule.requestPolicy?.path === `/repos/${fixtureRepository}/actions/runs/**`) {
              if (change === "repository") {
                rule.requestPolicy.path = "/repos/other/unselected/actions/runs/**";
              } else {
                rule.requestPolicy.method = "POST";
              }
            }
          }
          assert.equal(await shapeIsValid(spec), false);
          await assert.rejects(insert(revision.id, spec), { code: "23514" });
        }

        // Enroll a real narrower Source through TokenService. Its synthetic issuer
        // grants Git read only; an otherwise valid Actions revision must not reuse it.
        const narrower = await openShellDefault.owner.createSource(
          {
            type: "github-app-installation",
            namespaceId,
            name: "Git without Actions",
            credentialClientId: clientId,
            deployment: false,
            scope: {
              appId: fixtureAppId,
              installationId: fixtureInstallationId,
              repositories: [{ repository: fixtureRepository, repositoryId: fixtureRepositoryId }],
              permissions: { metadata: "read", contents: "read" },
            },
          },
          t.signal,
        );
        const binding = revision.credentialDeployment!.bindings.find(
          ({ consumer }) => consumer.kind === "repository",
        );
        assert.ok(binding);
        const missingActions = JSON.parse(
          JSON.stringify(original).replaceAll(binding.sourceRef.id, narrower.id),
        );
        assert.equal(await shapeIsValid(missingActions), true);
        await assert.rejects(insert(revision.id, missingActions), {
          code: "23514",
          message: "GitHub Actions reads require a ready Source with Actions read permission",
        });
        const removed = await openShellDefault.request(
          "DELETE",
          `${base}/credential-sources/${narrower.id}`,
        );
        assert.equal(removed.statusCode, 204, removed.body);
      };

      const makeOpenShellRuntime = async (deploymentNetworkGrants?: boolean) => {
        const installation = structuredClone(baseInstallation);
        installation.drivers.compute.id = controller.selectedDriver("compute").id;
        const sandboxConfig = installation.drivers.sandbox.configuration;
        sandboxConfig.policy.networkPolicies[0]!.endpoints[0]!.host = "baseline.example.test";
        if (deploymentNetworkGrants !== undefined) {
          Object.assign(sandboxConfig.policy, { deploymentNetworkGrants });
        }
        const fullInstallation = {
          ...installation,
          iam: defaultUsersIAM(),
          backend: [...installation.backend, backend],
          repository: { id: backend.drivers.repo, configuration: { sessionDurationSeconds: 600 } },
          sandboxNetworkPolicyCeiling: [],
          ...(scenario.disablePublicGit && { sandboxNetworkPolicyDefaults: [] }),
          repositoryNetworkPolicyCeiling: [
            { repository: fixtureRepository, access: "read" as const },
          ],
          runtime: { nativeWorkerSupport: "custom-image" as const },
          drivers: {
            ...installation.drivers,
            credential_proxy: { id: "openshell-repository-delivery", implementation: "openshell" },
            token_service: { id: "occ", configuration: {} },
          },
        };
        const runtime = await loadInstallationFile(t, fullInstallation, {
          createOpenShellBackend: (definition) =>
            createOpenShellBackend(definition, { gatewayClient: openShellGateway }),
        });
        assert.ok(runtime?.repositoryRegistry && runtime.repositoryAdmission);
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
        const occ = OpenClawController.forInstallation(
          controller.installation,
          {
            state,
            ...admissionOptions(runtime),
            credentialSourceDelivery: delivery,
            namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
            backends: runtime.installation.backend,
          },
          runtime.repositoryAdmission,
        );
        for (const capability of ["iam", "configuration", "secret"] as const) {
          const selected = controller.selectedDriver(capability);
          occ.registerDriver(selected);
          occ.selectDriver(capability, selected.id);
        }
        occ.registerDriver(runtime.computeDriver);
        occ.selectDriver("compute", runtime.computeDriver.id);
        installSelectedSandboxDrivers(occ, runtime);
        occ.installPluginDrivers([new OCCPluginDriver()]);
        const owner = await installTokenServiceDriver(
          occ,
          withInstallationSecret(runtime, driver),
          state,
          {
            githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
          },
        );
        assert.ok(owner instanceof OCCTokenServiceDriver);
        const app = createApp(occ);
        return {
          owner,
          runtime,
          occ,
          request: (
            method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
            url: string,
            body?: unknown,
          ) => inject(method, url, body, app),
        };
      };

      const openShellDefault = await makeOpenShellRuntime();
      const appKey = github.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
      const clientRes = await openShellDefault.request("POST", "/credential-clients", {
        kind: "github-app",
        displayName: "Actions Downloads GitHub App",
        appId: fixtureAppId,
        privateKey: appKey,
      });
      assert.equal(clientRes.statusCode, 201, clientRes.body);
      const clientId: string = clientRes.json().data.id;

      const modelSourceRes = await openShellDefault.request("POST", `${base}/credential-sources`, {
        name: "Actions OpenAI Model",
        type: "static",
        config: { provider_preset: "openai" },
        secret: `sk-actions-openai-${randomUUID()}`,
      });
      assert.equal(modelSourceRes.statusCode, 201, modelSourceRes.body);
      const modelSourceId: string = modelSourceRes.json().data.id;

      const configRes = await openShellDefault.request("POST", `${base}/configurations`, {
        kind: "agent",
        values: createHarnessConfiguration("codex", "fixture-model"),
      });
      assert.equal(configRes.statusCode, 201, configRes.body);
      const configId: string = configRes.json().data.id;

      // Exercise real Worker authorization against persisted state. Compute is stubbed here;
      // this proves saved-policy revalidation, not native provisioning or model execution.
      const reconcileSavedRevisionWithWorker = async (
        workerRuntime: Awaited<ReturnType<typeof makeOpenShellRuntime>>["runtime"],
        rev: Readonly<AgentRevision>,
      ) => {
        const compute = workerRuntime.computeDriver;
        assert.ok(compute instanceof KubernetesComputeDriver);
        const ready = ({ namespaceId: ns, agentId: agt, id }: Readonly<AgentRevision>) => ({
          namespaceId: ns,
          agentId: agt,
          revisionId: id,
          ready: true,
        });
        t.mock.method(compute, "preflight", async () => ({ warnings: [] }));
        const prepare = t.mock.method(
          compute,
          "prepareRevision",
          async (revision: AgentRevision, context?: ComputeRevisionContext) => {
            assert.equal(typeof context?.configureCredentialDeployment, "function");
            return ready(revision);
          },
        );
        t.mock.method(compute, "observeRevision", async () => ({ state: "running" as const }));
        t.mock.method(compute, "activateRevision", async () => {});
        t.mock.method(compute, "stopRevision", async () => {});
        t.mock.method(compute, "retireRevision", async () => {});

        const workKey = `agent_revision:${rev.id}:reconcile`;
        await pool.query(
          `UPDATE occ.controller_work SET available_at = clock_timestamp() + interval '1 hour'
         WHERE namespace_id = $1 AND idempotency_key <> $2 AND state = 'queued'`,
          [namespaceId, workKey],
        );
        await pool.query(
          `UPDATE occ.controller_work SET available_at = clock_timestamp()
         WHERE namespace_id = $1 AND idempotency_key = $2 AND state = 'queued'`,
          [namespaceId, workKey],
        );

        const workerPool = new pg.Pool({ connectionString: caseDatabaseUrl });
        const worker = createControllerWorker({
          pool: workerPool,
          drivers: withInstallationSecret(workerRuntime, driver),
          githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
          pollIntervalMs: 15,
          maxAttempts: 1,
          emit() {},
        });
        try {
          await worker.start();
          await waitFor(workKey, async () => {
            const result = await state.read((view) => view.operations.findWork(workKey));
            if (result?.state === "failed_permanent") {
              assert.fail(`${workKey} failed: ${result.reasonCode}`);
            }
            return result?.state === "succeeded" ? result : undefined;
          });
          assert.ok(
            prepare.mock.calls.some(({ arguments: [prepared] }) => prepared.id === rev.id),
            `expected Worker to prepare persisted revision ${rev.id}`,
          );
          const activeAgent = await state.read((view) =>
            view.agents.findAgent(namespaceId, rev.agentId),
          );
          assert.equal(activeAgent?.activeRevisionId, rev.id);
        } finally {
          await worker.stop();
        }
      };

      if (scenario.sandbox === "openshell") {
        const osAgentRes = await openShellDefault.request("POST", `${base}/agents`, {
          name: `OpenShell Actions Agent ${randomUUID()}`,
          configurationId: configId,
          executionMode: "dedicated",
          harnessAuth: { method: "credential_source", sourceId: modelSourceId },
          credentialSources: [{ sourceId: modelSourceId }],
          repositoryAccess: {
            githubAppClientId: clientId,
            defaultProfile: "github-repository",
            repositories: [{ repositoryRef: "app", access: "read" }],
          },
        });
        assert.equal(osAgentRes.statusCode, 201, osAgentRes.body);
        const osAgentId: string = osAgentRes.json().data.id;

        const osDeployRes = await openShellDefault.request(
          "POST",
          `${base}/agents/${osAgentId}/deploy`,
          {},
        );
        assert.equal(osDeployRes.statusCode, 202, osDeployRes.body);
        const osRev = await openShellDefault.occ.transact((unit) =>
          unit.revisions.findRevision(namespaceId, osAgentId, osDeployRes.json().data.id),
        );
        assert.ok(osRev?.credentialDeployment);
        if (scenario.legacyInventory) {
          const supports = installationControllerOptions(
            openShellDefault.runtime,
          ).supportsCredentialDeployment!;
          const reasons: string[] = [];
          assert.equal(
            supports({
              sandbox: openShellDefault.occ.selectedDriver("sandbox"),
              proxy: openShellDefault.occ.selectedDriver("credential_proxy"),
              policy: osRev.credentialDeployment,
              revision: osRev,
              deploymentGrants: osRev.sandboxPolicy?.deploymentGrants,
              explain: (reason) => reasons.push(reason),
            }),
            false,
          );
          assert.match(reasons.join(" "), /262144 bytes/);
        }
        assertActionsApi(osRev, !scenario.legacyInventory);
        if (!scenario.legacyInventory) {
          await assertActionsPersistence(osRev);
        }
        assert.equal(osRev.sandboxPolicy?.deploymentGrants?.length, expectedGrantCount);
        assert.equal(osRev.sandboxPolicy?.additions.length, 0);
        // Exercise the database constraint's predicate on a real persisted revision.
        // Keep request membership intact so the refusal specifically protects credential overlap.
        const stored = await pool.query(
          "SELECT admitted_spec FROM occ.agent_revisions WHERE id = $1",
          [osRev.id],
        );
        const spec = structuredClone(stored.rows[0].admitted_spec);
        const checked = async (value: unknown) =>
          (
            await pool.query(
              "SELECT occ.sandbox_deployment_network_grants_are_valid($1::jsonb) AS valid",
              [JSON.stringify(value)],
            )
          ).rows[0].valid;
        assert.equal(await checked(spec), true);
        const oldHost = spec.sandbox_policy.deploymentGrants[0].host;
        spec.sandbox_policy.deploymentGrants[0].host = "git*ub.com";
        spec.credential_deployment.networkAccessPolicy.allowed.find(
          (rule: { host: string }) => rule.host === oldHost,
        ).host = "git*ub.com";
        assert.equal(
          await checked(spec),
          false,
          "a GET-only wildcard cannot overlap a credentialed Git host",
        );
        await assert.rejects(insert(osRev.id, spec), {
          code: "23514",
          constraint: "agent_revisions_deployment_network_grants_valid",
        });

        if (scenario.disablePublicGit) {
          assert.equal(
            Object.hasOwn(osRev.sandboxPolicy!.defaults, PUBLIC_GIT_READ_RULE_NAME),
            false,
          );
        }
        const osActionsAllowed = osRev.credentialDeployment.networkAccessPolicy.allowed.filter(
          (m) => downloadHosts.has(m.host),
        );
        assert.equal(osActionsAllowed.length, expectedGrantCount);
        assert.ok(
          osActionsAllowed.every(
            (m) =>
              m.binary === "/usr/local/bin/gh" &&
              m.requestPolicy?.type === "http" &&
              m.requestPolicy.method === "GET" &&
              m.requestPolicy.path === "/**",
          ),
        );
        assert.equal(
          osRev.credentialDeployment.bindings
            .flatMap(({ injectionPolicy }) => injectionPolicy.allowedRequests)
            .some((m) => downloadHosts.has(m.host)),
          false,
        );
        const osRoutes = narrowOpenShellRepositoryRoutes(
          osRev,
          compileOpenShellCredentialPolicy(
            osRev.credentialDeployment,
            osRev.sandboxPolicy!.defaults,
            false,
          ).credentialRoutes,
        );
        const osPolicies = openShellRepositoryDeploymentPolicy(
          osRev,
          { version: 1, network_policies: osRev.sandboxPolicy!.defaults },
          osRoutes,
        );
        assert.equal(osPolicies.repositoryPublicRuleNames.size, 1);
        const [osGroupRuleName] = [...osPolicies.repositoryPublicRuleNames];
        assert.equal(
          Object.hasOwn(asRecord(osPolicies.idle.network_policies)!, osGroupRuleName!),
          false,
        );
        const osGroupRule = asRecord(
          asRecord(osPolicies.combined.network_policies)![osGroupRuleName!],
        );
        assert.equal((osGroupRule?.endpoints as unknown[])?.length, expectedGrantCount);
        const osWithdrawn = stagedCredentialPolicies(
          { version: 1, network_policies: osRev.sandboxPolicy!.defaults },
          osRev,
          osRev.sandboxPolicy!,
          new Set(["model"]),
          false,
        );
        assert.equal(
          Object.hasOwn(asRecord(osWithdrawn.admitted.network_policies)!, osGroupRuleName!),
          false,
        );
        assert.equal(
          Object.values(asRecord(osWithdrawn.admitted.network_policies)!).some((value) =>
            (asRecord(value)?.endpoints as Record<string, unknown>[]).some(
              (endpoint) => endpoint.host === "api.github.com" && endpoint.credential_binding,
            ),
          ),
          false,
          "withdrawing the repository removes Actions API injection",
        );

        // OpenShell explicit opt-out (deploymentNetworkGrants: false):
        // (a) Recovering the already-persisted osRev under the opt-out Worker preserves its 2 frozen hosts.
        // (b) Admitting a new revision under deploymentNetworkGrants: false persists 0 Actions download hosts.
        const openShellOptOut = await makeOpenShellRuntime(false);
        await reconcileSavedRevisionWithWorker(openShellOptOut.runtime, osRev);
        assertActionsApi(osRev, !scenario.legacyInventory);

        const osOptOutAgent = await openShellOptOut.request("POST", `${base}/agents`, {
          name: `OpenShell Actions OptOut ${randomUUID()}`,
          configurationId: configId,
          executionMode: "dedicated",
          harnessAuth: { method: "credential_source", sourceId: modelSourceId },
          credentialSources: [{ sourceId: modelSourceId }],
          repositoryAccess: {
            githubAppClientId: clientId,
            defaultProfile: "github-repository",
            repositories: [{ repositoryRef: "app", access: "read" }],
          },
        });
        assert.equal(osOptOutAgent.statusCode, 201, osOptOutAgent.body);
        const osOptOutDeploy = await openShellOptOut.request(
          "POST",
          `${base}/agents/${osOptOutAgent.json().data.id}/deploy`,
          {},
        );
        assert.equal(osOptOutDeploy.statusCode, 202, osOptOutDeploy.body);
        const osOptOutRev = await openShellOptOut.occ.transact((unit) =>
          unit.revisions.findRevision(
            namespaceId,
            osOptOutAgent.json().data.id,
            osOptOutDeploy.json().data.id,
          ),
        );
        assert.ok(osOptOutRev?.credentialDeployment);
        assertActionsApi(osOptOutRev, false);
        assert.equal(
          osOptOutRev.credentialDeployment.networkAccessPolicy.allowed.some((m) =>
            downloadHosts.has(m.host),
          ),
          false,
        );

        return;
      }

      // Box admits the same Actions routes independently of public Git and ordinary rules.
      const boxOptions = boxSelection(k8sNamespace, "amd64");
      const boxBaseInstallation = structuredClone(baseInstallation);
      Object.assign(boxBaseInstallation.drivers.compute.configuration.network, {
        excludedCidrs: managedBoxSelection.excludedCidrs,
      });
      Reflect.deleteProperty(boxBaseInstallation.drivers, "credential_gateway");
      const makeBoxRuntime = async (downloads = true) => {
        const installation = {
          ...boxBaseInstallation,
          backend: [backend],
          repository: { id: backend.drivers.repo, configuration: { sessionDurationSeconds: 600 } },
          sandboxNetworkPolicyCeiling: [],
          ...(scenario.disablePublicGit && { sandboxNetworkPolicyDefaults: [] }),
          repositoryNetworkPolicyCeiling: [
            { repository: fixtureRepository, access: "read" as const },
          ],
          runtime: { nativeWorkerSupport: "custom-image" as const },
          drivers: {
            ...boxBaseInstallation.drivers,
            compute: {
              ...boxBaseInstallation.drivers.compute,
              id: controller.selectedDriver("compute").id,
            },
            credential_proxy: { id: "strands-box-sandbox", implementation: "strands-box" },
            token_service: { id: "occ", configuration: {} },
            sandbox: {
              id: "strands-box-sandbox",
              configuration: {
                ...boxOptions,
                kubernetes: {
                  ...boxOptions.kubernetes,
                  stockLauncher: {
                    namespace: k8sNamespace,
                  },
                },
                policy: {
                  ...boxOptions.policy,
                  deploymentNetworkGrants: downloads,
                },
              },
            },
          },
        };
        const runtime = await loadInstallationFile(t, installation);
        assert.ok(runtime?.repositoryRegistry && runtime.repositoryAdmission);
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
            ...admissionOptions(runtime),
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
        await installTokenServiceDriver(boxed, withInstallationSecret(runtime, driver), state, {
          githubAppIssuerOptions: { apiOrigin, ca: tls.ca, clock },
        });
        const app = createApp(boxed);
        return {
          runtime,
          boxed,
          request: (
            method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
            url: string,
            body?: unknown,
          ) => inject(method, url, body, app),
        };
      };

      const deployBoxAgent = async (allowActionsDownloads?: boolean) => {
        const active = await makeBoxRuntime(allowActionsDownloads);
        const agentRes = await active.request("POST", `${base}/agents`, {
          name: `Box Actions ${randomUUID()}`,
          configurationId: configId,
          executionMode: "dedicated",
          harnessAuth: { method: "credential_source", sourceId: modelSourceId },
          credentialSources: [{ sourceId: modelSourceId }],
          repositoryAccess: {
            githubAppClientId: clientId,
            defaultProfile: "github-repository",
            repositories: [{ repositoryRef: "app", access: "read" }],
          },
        });
        assert.equal(agentRes.statusCode, 201, agentRes.body);
        const boxAgentId: string = agentRes.json().data.id;
        const deployed = await active.request("POST", `${base}/agents/${boxAgentId}/deploy`, {});
        assert.equal(deployed.statusCode, 202, deployed.body);
        const rev = await active.boxed.transact((unit) =>
          unit.revisions.findRevision(namespaceId, boxAgentId, deployed.json().data.id),
        );
        assert.ok(rev?.credentialDeployment);
        active.runtime.computeDriver.validateExecutionAdmission!(rev, "stored");
        return rev;
      };

      const boxPublicRev = await deployBoxAgent(scenario.allowActionsDownloads);
      const expectedDownloads = scenario.allowActionsDownloads === false ? 0 : expectedGrantCount;
      if (scenario.disablePublicGit) {
        assert.deepEqual(boxPublicRev.sandboxPolicy?.defaults, {});
      }
      assert.equal(boxPublicRev.sandboxPolicy?.deploymentGrants?.length ?? 0, expectedDownloads);
      assertActionsApi(boxPublicRev, expectedDownloads > 0 && !scenario.legacyInventory);
      if (expectedDownloads > 0 && !scenario.legacyInventory) {
        await assertActionsPersistence(boxPublicRev);
      }
      assert.equal(boxPublicRev.sandboxPolicy?.additions.length, 0);
      const boxActionsAllowed =
        boxPublicRev.credentialDeployment!.networkAccessPolicy.allowed.filter((m) =>
          downloadHosts.has(m.host),
        );
      assert.equal(boxActionsAllowed.length, expectedDownloads);
      assert.ok(
        boxPublicRev.credentialDeployment!.networkAccessPolicy.allowed.every(
          (m) => m.binary === ANY_EXECUTABLE && !Object.hasOwn(m, "subject"),
        ),
      );
      assert.equal(
        boxPublicRev
          .credentialDeployment!.bindings.flatMap(
            ({ injectionPolicy }) => injectionPolicy.allowedRequests,
          )
          .some((m) => downloadHosts.has(m.host)),
        false,
      );
      const compiledBox = compileStockRoutes(boxPublicRev.credentialDeployment!);
      assert.equal(
        compiledBox.expectedPhantomEnvs.includes("GITHUB_TOKEN"),
        !scenario.legacyInventory,
        "metadata keeps the managed gh placeholder available when Actions downloads are disabled",
      );
      assert.equal(
        compiledBox.routes.some((r) =>
          r.policy.includes(
            scenario.legacyInventory
              ? ".contains(context.input.host) && context.input.port == 443"
              : 'context.input.host like "productionresultssa*.blob.core.windows.net"',
          ),
        ),
        expectedDownloads > 0,
      );
      assert.equal(
        compiledBox.routes.some((r) => /results-receiver|blob\.core\.windows\.net/u.test(r.egress)),
        false,
      );

      if (!scenario.recovery) {
        return;
      }

      // Strands Box saved-revision recovery: toggling deploymentNetworkGrants: false preserves
      // the already-persisted boxPublicRev through Worker reconciliation & stock validation,
      // while a new revision deployed for the same Agent honors the opt-out (0 download hosts).
      const boxOptOutForSameAgent = await makeBoxRuntime(false);
      const optedOutBoxConfig = boxOptOutForSameAgent.runtime.installation.drivers.sandbox
        ?.configuration as unknown as StrandsBoxOptions;
      assert.ok(optedOutBoxConfig);
      assert.equal(validateStockRevision(boxPublicRev, optedOutBoxConfig).sourceId, modelSourceId);
      await reconcileSavedRevisionWithWorker(boxOptOutForSameAgent.runtime, boxPublicRev);
      assertActionsApi(boxPublicRev, !scenario.legacyInventory);
      // Simulate completed Stop on the active revision, then deploy a fresh revision of the
      // same Agent with deploymentNetworkGrants disabled must omit both download grants.
      await pool.query(
        `UPDATE occ.agents
         SET active_revision_id = NULL, desired_runtime_state = 'stopped'
       WHERE namespace_id = $1 AND id = $2`,
        [namespaceId, boxPublicRev.agentId],
      );
      const boxRedeployUnderOptOut = await boxOptOutForSameAgent.request(
        "POST",
        `${base}/agents/${boxPublicRev.agentId}/deploy`,
        {},
      );
      assert.equal(boxRedeployUnderOptOut.statusCode, 202, boxRedeployUnderOptOut.body);
      const boxSameAgentOptOutRev = await boxOptOutForSameAgent.boxed.transact((unit) =>
        unit.revisions.findRevision(
          namespaceId,
          boxPublicRev.agentId,
          boxRedeployUnderOptOut.json().data.id,
        ),
      );
      assert.ok(boxSameAgentOptOutRev?.credentialDeployment);
      assertActionsApi(boxSameAgentOptOutRev, false);
      assert.equal(
        boxSameAgentOptOutRev.credentialDeployment.networkAccessPolicy.allowed.some((m) =>
          downloadHosts.has(m.host),
        ),
        false,
      );
    },
  );
}
