import { channelEgressOptions, slackChannelDrivers } from "./channel-egress.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import { KubernetesSecretDriver } from "../../apps/controller/src/drivers/secret/kubernetes/index.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { validateGitHubRepositoryRegistry } from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { NativeIAMDriver, inMemoryNativeIAMStateStore } from "../../packages/iam/src/index.ts";
import { InMemoryPlatformState } from "../../packages/occ/src/index.ts";
import { createConsoleAppFixture } from "./console-app.mjs";
import { unexpectedNodeEnrollment } from "./kubernetes-compute.ts";
import type {
  AccessBinding,
  Agent,
  Role,
  SecretDriver,
  ServicePrincipal,
} from "../../packages/contracts/src/index.ts";
import {
  CredentialSourceResponse,
  IAMRoleResponse,
} from "../../packages/contracts/src/api/resources.ts";
import type { NativeIAMState } from "../../packages/iam/src/index.ts";
import type { PlatformStateStore } from "../../packages/occ/src/index.ts";
import type { createKubernetesClientConfiguration } from "../../apps/controller/src/drivers/kubernetes/client.ts";
import type { CleanupRegistrar } from "./cleanup-registrar.ts";

type KubernetesSdk = Awaited<ReturnType<typeof createKubernetesClientConfiguration>>["sdk"];
type CoreClient = InstanceType<KubernetesSdk["CoreV1Api"]>;
type AppsClient = InstanceType<KubernetesSdk["AppsV1Api"]>;
type KubernetesNamespace = Awaited<ReturnType<CoreClient["readNamespace"]>>;
type KubernetesSecret = Awaited<ReturnType<CoreClient["readNamespacedSecret"]>>;
type StoredNamespace = {
  metadata: NonNullable<KubernetesNamespace["metadata"]> & { name: string };
  status: { phase: string };
};
type ManagedPolicy = Pick<NativeIAMState, "identities" | "roles" | "bindings">;
type RepositoryLaunchOptions = {
  secretDriver?: SecretDriver;
  filesystemConfiguration?: boolean;
  gatewaySources?: boolean;
};
type AgentPrincipal = Pick<Agent, "servicePrincipalId">;

/** Real Console/API/Drivers with passive storage, but no cluster or external providers. */
export async function createConsoleRepositoryLaunchFixture(
  t: CleanupRegistrar,
  {
    secretDriver: suppliedSecretDriver,
    filesystemConfiguration,
    gatewaySources = false,
  }: RepositoryLaunchOptions = {},
) {
  const tokenServiceId = "console-launch-token-service";
  const resources = {
    requests: { cpu: "100m", memory: "64Mi" },
    limits: { cpu: "250m", memory: "128Mi" },
  };
  // Dedicated Agents need gateway routing, node enrollment and a Gateway node selector, or
  // deployment admission refuses them.
  const compute = new KubernetesComputeDriver(
    {
      gatewayRouting: {
        hostname: "agents.example.test",
        gatewayName: "gateways",
        gatewayNamespace: "controller",
        envoyNamespace: "envoy",
      },
      authentication: { mode: "inCluster" },
      images: { gateway: "gateway:local", agent: "agent:local", requireImmutableDigest: false },
      resources: {
        gateway: resources,
        agent: resources,
        namespace: { quota: { pods: "10" }, containerDefaults: resources },
      },
      network: {
        dns: { namespace: "kube-system", podLabels: { app: "dns" } },
        gatewayPort: 8080,
        gatewayTrustedProxyCidrs: ["127.0.0.1/32"],
        repositoryCredentials: {
          namespace: "controller",
          podLabels: { app: "credentials" },
          port: 8443,
        },
      },
      servicePrincipalCredentials: { mode: "disabled" },
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        gatewayNodeSelector: { "oce-role": "control" },
        channelEgress: channelEgressOptions,
      },
    },
    {
      id: "console-launch-compute",
      nodeEnrollment: unexpectedNodeEnrollment(),
      channelDrivers: slackChannelDrivers,
    },
  );
  // This draft/deploy fixture has no PostgreSQL provisioning queue.
  assert.ok(Reflect.set(compute, "agentProvisioning", undefined));
  const namespaces = new Map<string, StoredNamespace>();
  const secrets = new Map<string, KubernetesSecret>();
  const notFound = () =>
    Object.assign(new Error("Fixture Kubernetes resource missing."), {
      statusCode: 404,
    });
  // Only Kubernetes transport/storage is substituted. The real Driver generates
  // credentials and validates ownership/completeness; no workload is started.
  const clients = {
    core: {
      async listNamespace({ labelSelector } = {}) {
        assert.ok(typeof labelSelector === "string");
        const [label, value] = labelSelector.split("=");
        return {
          items: [...namespaces.values()].filter(
            ({ metadata }) => label !== undefined && metadata.labels?.[label] === value,
          ),
        };
      },
      async readNamespace({ name }) {
        const value = namespaces.get(name);
        if (!value) {
          throw notFound();
        }
        return structuredClone(value);
      },
      async readNamespacedSecret({ namespace, name }) {
        const value = secrets.get(`${namespace}/${name}`);
        if (!value) {
          throw notFound();
        }
        return structuredClone(value);
      },
      async createNamespacedSecret({ namespace, body }) {
        assert.ok(body.metadata?.name);
        const key = `${namespace}/${body.metadata.name}`;
        assert.equal(secrets.has(key), false);
        const { stringData, ...rest } = body;
        assert.ok(stringData);
        const saved = {
          ...structuredClone(rest),
          metadata: { ...body.metadata, uid: randomUUID(), resourceVersion: "1" },
          data: Object.fromEntries(
            Object.entries(stringData).map(([name, value]) => [
              name,
              Buffer.from(value).toString("base64"),
            ]),
          ),
        };
        secrets.set(key, saved);
        return structuredClone(saved);
      },
    },
    apps: {
      async listNamespacedDeployment() {
        return { items: [] };
      },
    },
  } satisfies {
    core: Pick<
      CoreClient,
      "listNamespace" | "readNamespace" | "readNamespacedSecret" | "createNamespacedSecret"
    >;
    apps: Pick<AppsClient, "listNamespacedDeployment">;
  };
  assert.ok(Reflect.set(compute, "apiClients", Promise.resolve(clients)));
  const secretDriver =
    suppliedSecretDriver ?? new KubernetesSecretDriver({ authentication: { mode: "inCluster" } });
  if (suppliedSecretDriver === undefined) {
    assert.ok(Reflect.set(secretDriver, "client", Promise.resolve(clients.core)));
  }
  const state = new InMemoryPlatformState();
  let managedPolicy: ManagedPolicy = { identities: [], roles: [], bindings: [] };
  const storage: PlatformStateStore = {
    read: (work) => state.read(work),
    async transact(work) {
      const result = await state.transact(work);
      // IAM reads a committed projection, including during a subsequent State
      // transaction. Reentering memory State.read there would wait on itself.
      managedPolicy = await state.read(async (unit) => {
        const identities: ServicePrincipal[] = [];
        const roles: Role[] = [];
        const bindings: AccessBinding[] = [];
        for (const namespace of await unit.namespaces.listNamespaces()) {
          identities.push(
            ...(await unit.agents.listAgents(namespace.id)).map<ServicePrincipal>((agent) => ({
              id: agent.servicePrincipalId,
              kind: "service_principal",
              namespaceId: namespace.id,
              agentId: agent.id,
            })),
          );
          roles.push(...(await unit.iamPolicy.listRoles(namespace.id)));
          bindings.push(...(await unit.iamPolicy.listAccessBindings(namespace.id)));
        }
        return { identities, roles, bindings };
      });
      return result;
    },
  };
  const provider = {
    id: "console-repositories",
    type: "github",
    configuration: { registryPath: "/unused/console/registry.json" },
    drivers: { repo: "console-repository-driver" },
  };
  const fixture = await createConsoleAppFixture(t, {
    state: storage,
    backends: [provider],
    computeDriver: compute,
    secretDriver,
    recordOperations: true,
    filesystemConfiguration,
    dedicatedModelDelivery: () => "direct",
    ...(gatewaySources && {
      // Admission uses the actual qualified owner/Compute classes. The Kubernetes API below is
      // passive fixture storage; this does not exercise Worker or Gateway delivery.
      gatewayStartupSourceDelivery: (selectedCompute: unknown, owner: unknown) =>
        selectedCompute === compute &&
        selectedCompute instanceof KubernetesComputeDriver &&
        owner instanceof OCCTokenServiceDriver &&
        owner.id === tokenServiceId,
    }),
    // Credential provisioning requires a configured browser CSRF origin.
    publicOrigin: true,
  });
  await fixture.bootstrap("Repository demo");
  const instanceId = await fixture.controller.activateTokenServiceInstance(
    tokenServiceId,
    randomUUID(),
  );
  const owner = new OCCTokenServiceDriver(
    tokenServiceId,
    fixture.controller.installation.id,
    secretDriver,
    instanceId,
    storage,
  );
  fixture.controller.registerDriver(owner);
  fixture.controller.selectDriver("token_service", owner.id);
  // Namespace provisioning is outside this Console journey. Seed its completed
  // lifecycle through State, not by replacing any Agent admission decision.
  const namespace = await fixture.createNamespace("Engineering");
  await storage.transact((unit) =>
    unit.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  const namespaceName = kubernetesNamespaceName(namespace.id);
  // Single-cluster workloads and canonical storage use the same tenant namespace.
  // Seed completed provisioning with the real Driver's ownership and storage labels.
  const controlNamespace = compute["gatewayNamespaceManifest"]({ namespaceId: namespace.id });
  assert.equal(controlNamespace.metadata.name, namespaceName);
  namespaces.set(controlNamespace.metadata.name, {
    ...controlNamespace,
    status: { phase: "Active" },
  });
  const repo = new GitHubRepositoryPolicy(
    {
      driverId: provider.drivers.repo,
      backendId: provider.id,
    },
    validateGitHubRepositoryRegistry(
      {
        version: 1,
        backendId: provider.id,
        providerInstanceId: "console-repository-provider",
        appId: "123",
        githubInstallationId: "456",
        maximumDurationSeconds: 3600,
        repositories: ["application", "documentation"].map((name, index) => ({
          repositoryRef: name,
          repositoryId: String(789 + index),
          repository: `example/${name}`,
          namespaces: [
            {
              namespaceId: namespace.id,
              profiles: ["git-read", "git-write", "git-full"],
            },
          ],
        })),
      },
      provider.id,
    ),
    { sessionDurationSeconds: 600 },
  );
  assert.ok(fixture.controller);
  fixture.controller.registerDriver(repo);
  fixture.controller.selectDriver("repo", repo.id);
  // Read managed policy written through the actual IAM API. The adapter supplies
  // state only; NativeIAMDriver remains the authorization decision owner.
  const iam = new NativeIAMDriver(
    inMemoryNativeIAMStateStore(async () => {
      return {
        ...fixture.policy,
        identities: [...fixture.policy.identities, ...managedPolicy.identities],
        roles: [...fixture.policy.roles, ...managedPolicy.roles],
        bindings: [...fixture.policy.bindings, ...managedPolicy.bindings],
      };
    }),
    { id: "console-launch-iam" },
  );
  fixture.controller.registerDriver(iam);
  fixture.controller.selectDriver("iam", iam.id);
  const response = await fixture.request("POST", `/namespaces/${namespace.id}/credential-sources`, {
    body: { name: "Demo model credential", type: "static", secret: "synthetic-model-credential" },
  });
  const modelSource = fixture.fixtureResponse(
    response,
    201,
    CredentialSourceResponse,
    "create model Source",
  ).data;
  // This fixture IAM exposes committed policy rather than transactional delegation. Arrange the
  // Agent's exact Source use through the real Namespace IAM API when a scenario requires it.
  let sourceRoleId: string | undefined;
  async function grantSourceAccess(
    agent: AgentPrincipal,
    source: { readonly id: string },
  ): Promise<void> {
    if (sourceRoleId === undefined) {
      const role = await fixture.request("POST", `/namespaces/${namespace.id}/iam/roles`, {
        body: {
          name: "Agent Credential Source access",
          permissions: [{ action: "operate", resourceKind: "credential_source" }],
        },
      });
      sourceRoleId = fixture.fixtureResponse(role, 201, IAMRoleResponse, "create Role").data.id;
    }
    const binding = await fixture.request(
      "POST",
      `/namespaces/${namespace.id}/iam/access-bindings`,
      {
        body: {
          subjectKind: "identity",
          subjectId: agent.servicePrincipalId,
          roleId: sourceRoleId,
          resourceKind: "credential_source",
          resourceId: source.id,
        },
      },
    );
    assert.equal(binding.status, 201);
  }
  const grantModelAccess = (agent: AgentPrincipal) => grantSourceAccess(agent, modelSource);
  return { fixture, namespace, modelSource, grantModelAccess, grantSourceAccess };
}
