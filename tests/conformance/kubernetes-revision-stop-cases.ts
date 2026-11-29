import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mock, type TestContext } from "node:test";

import {
  KubernetesComputeDriver,
  createKubernetesComputeDriver,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  ComputeStopYieldedError,
  withComputeWorkWaiting,
  withYieldingComputeStop,
  withYieldingGatewayDrain,
} from "../../apps/controller/src/drivers/compute/operation-context.ts";
import type { createKubernetesClientConfiguration } from "../../apps/controller/src/drivers/kubernetes/client.ts";
import type { SandboxDriver } from "../../packages/contracts/src/index.ts";
import {
  DependencyUnavailableError,
  SandboxGatewayUnavailableError,
} from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import {
  apiKeyAuth,
  digest,
  labelSelectorLabels,
  options,
  preparedAuth,
  routedOptions,
  routedRevision,
  tenant,
} from "../helpers/kubernetes-routed-scenarios.mjs";
import { DEDICATED_OPENCLAW_SUPPORT } from "../helpers/sandbox-driver.ts";
import { openShellDriver } from "../integration/sandbox-driver-openshell-fixture.ts";
import { twoClusterOptions } from "./kubernetes-gateway-routing-cases.ts";

type KubernetesSdk = Awaited<ReturnType<typeof createKubernetesClientConfiguration>>["sdk"];
type AppsApi = InstanceType<KubernetesSdk["AppsV1Api"]>;
type CoreApi = InstanceType<KubernetesSdk["CoreV1Api"]>;
type ObjectApi = InstanceType<KubernetesSdk["KubernetesObjectApi"]>;
type ReadNamespace = Parameters<CoreApi["readNamespace"]>[0];
type ReadDeployment = Parameters<AppsApi["readNamespacedDeployment"]>[0];
type DeleteDeployment = Parameters<AppsApi["deleteNamespacedDeployment"]>[0];
type DeleteService = Parameters<CoreApi["deleteNamespacedService"]>[0];
type DeleteServiceAccount = Parameters<CoreApi["deleteNamespacedServiceAccount"]>[0];
type DeleteClaim = Parameters<CoreApi["deleteNamespacedPersistentVolumeClaim"]>[0];
type DeleteObject = Parameters<ObjectApi["delete"]>;
type ReadObject = Parameters<ObjectApi["read"]>[0];
type ListPods = Parameters<CoreApi["listNamespacedPod"]>[0];
type SandboxCleanup = NonNullable<SandboxDriver["cleanup"]>;

export function lifecycleNamespaceReads(
  driver: KubernetesComputeDriver,
  namespace: string,
  namespaceId: string,
) {
  const namespaceResource = {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      name: namespace,
      labels: {
        "app.kubernetes.io/managed-by": "openclaw-enterprise",
        "openclaw.dev/namespace": namespaceId,
      },
      annotations: { "openclaw.dev/namespace-id": namespaceId },
    },
  };
  return {
    async listNamespace() {
      return { apiVersion: "v1", kind: "NamespaceList", items: [namespaceResource] };
    },
    async readNamespace({ name }: ReadNamespace) {
      if (name === kubernetesNamespaceName(tenant.id)) {
        return {
          ...driver["gatewayNamespaceManifest"]({ namespaceId: tenant.id }),
          status: { phase: "Active" },
        };
      }
      return structuredClone(namespaceResource);
    },
  };
}

function stopResourceNotFound() {
  return Object.assign(new Error("Not found"), { code: 404 });
}

async function readAbsentStopResource() {
  throw stopResourceNotFound();
}

const absentStopResourceReads = {
  readNamespacedConfigMap: readAbsentStopResource,
  readNamespacedSecret: readAbsentStopResource,
  readNamespacedService: readAbsentStopResource,
  readNamespacedServiceAccount: readAbsentStopResource,
};

export async function checkRevisionStopNamespaceOwnership(t: TestContext) {
  for (const operation of ["stopRevision", "retireRevision"] as const) {
    for (const [foreign, refusal] of [
      [undefined, undefined],
      ["gateway", /Refusing an unowned control-plane Gateway namespace/u],
      ["workload", /Refusing an unowned Kubernetes namespace for tenant/u],
    ] as const) {
      const driver = new KubernetesComputeDriver(twoClusterOptions());
      const revision = routedRevision(driver);
      const ownership = { namespaceId: revision.namespaceId, agentId: revision.agentId };
      const gateway = driver["gatewayNamespaceManifest"]({ namespaceId: revision.namespaceId });
      if (foreign === "gateway") {
        assert.ok(gateway.metadata.annotations);
        gateway.metadata.annotations["openclaw.dev/namespace-id"] = "ns_other";
      }
      const name = `gateway-${digest(revision.agentId)}`;
      const namespace = gateway.metadata.name;
      const deployment = driver["manifest"]("apps/v1", "Deployment", name, ownership, {
        name: namespace,
        plane: "control",
      });
      assert.ok(deployment.metadata.annotations);
      deployment.metadata.annotations["openclaw.dev/agent-revision-id"] = revision.id;
      deployment.metadata.uid = "gateway-uid";
      deployment.metadata.resourceVersion = "1";
      const beforeStop = t.mock.method(driver["lifecycle"], "beforeWorkloadStop");
      const deletions: DeleteDeployment[] = [];
      const absent = {
        networking: { readNamespacedNetworkPolicy: readAbsentStopResource },
        objects: { read: readAbsentStopResource },
      };
      Object.assign(driver, {
        apiClients: Promise.resolve({
          ...absent,
          core: {
            ...absentStopResourceReads,
            readNamespace: async () => gateway,
            listNamespacedPod: async () => ({ items: [] }),
          },
          apps: {
            readNamespacedDeployment: async () => deployment,
            async deleteNamespacedDeployment(request: DeleteDeployment) {
              deletions.push(request);
              assert.equal(beforeStop.mock.callCount(), 1);
            },
          },
        }),
        executionApiClients: Promise.resolve({
          ...absent,
          core: {
            ...absentStopResourceReads,
            // A foreign namespace at the canonical name is invisible to tenant discovery.
            listNamespace: async () => ({ items: [] }),
            async readNamespace({ name }: ReadNamespace) {
              assert.equal(name, kubernetesNamespaceName(revision.namespaceId));
              if (foreign === "workload") {
                return driver["manifest"]("v1", "Namespace", name, { namespaceId: "ns_other" });
              }
              throw stopResourceNotFound();
            },
          },
          apps: { readNamespacedDeployment: readAbsentStopResource },
        }),
      });

      const result = driver[operation](revision);
      if (refusal) {
        await assert.rejects(result, refusal, operation);
        assert.equal(beforeStop.mock.callCount(), 0);
        assert.deepEqual(deletions, []);
      } else {
        await result;
        assert.equal(beforeStop.mock.callCount(), 1);
        const preconditions =
          operation === "stopRevision"
            ? { uid: "gateway-uid", resourceVersion: "1" }
            : { uid: "gateway-uid" };
        assert.deepEqual(deletions, [{ name, namespace, body: { preconditions } }]);
      }
    }
  }
}

function workloadFixture(
  driver: KubernetesComputeDriver,
  revision: ReturnType<typeof routedRevision>,
  uid: string,
) {
  const namespace = kubernetesNamespaceName(revision.namespaceId);
  const namespaceReads = lifecycleNamespaceReads(driver, namespace, revision.namespaceId);
  const deploymentName = `agent-${digest(revision.agentId)}-rev-${digest(revision.id)}`;
  const deployment = driver["deployment"]({
    name: deploymentName,
    ownership: {
      namespaceId: revision.namespaceId,
      agentId: revision.agentId,
      servicePrincipalId: revision.servicePrincipalId,
      revisionId: revision.id,
    },
    namespace: { name: namespace, plane: "execution" },
    images: { runtime: "agent:local", workspaceSetup: options().images.gateway },
    serviceAccountName: `agent-${digest(revision.agentId)}`,
    role: "agent",
    environment: {},
    loggingLevel: "info",
    harnessAuth: preparedAuth(driver, namespace, false),
  });
  deployment.metadata.uid = uid;
  return { namespace, namespaceReads, deploymentName, deployment };
}

export async function checkContainmentRetirementRetry() {
  const cleanupCalls: Parameters<SandboxCleanup>[0][] = [];
  const deletionCalls: DeleteDeployment[] = [];
  let deploymentPresent = true;
  const sandboxDriver: SandboxDriver = {
    id: "sandbox-containment-only",
    implementation: "test/containment-only",
    capability: "sandbox",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: ["networking"],
    async cleanup(context) {
      assert.equal(deploymentPresent, false);
      cleanupCalls.push(context);
      if (cleanupCalls.length === 1) {
        throw new Error("sandbox cleanup failed");
      }
    },
  };
  const driver = new KubernetesComputeDriver(options(), { sandboxDriver });
  const revision = routedRevision(driver, {
    id: "revision-containment-retirement",
    sandboxDriverId: sandboxDriver.id,
  });
  const { namespace, namespaceReads, deploymentName, deployment } = workloadFixture(
    driver,
    revision,
    "containment-workload-uid",
  );
  const gatewayName = `gateway-${digest(revision.agentId)}`;
  let gatewayReads = 0;

  // Only Kubernetes transport observations are substituted; retirement and Sandbox dispatch
  // execute through the production driver against a supported containment-only extension.
  Object.assign(driver, {
    apiClients: Promise.resolve({
      core: {
        ...absentStopResourceReads,
        ...namespaceReads,
        async listNamespacedPod() {
          assert.equal(deploymentPresent, false);
          return { apiVersion: "v1", kind: "PodList", items: [] };
        },
        readNamespacedPersistentVolumeClaim: readAbsentStopResource,
      },
      apps: {
        async readNamespacedDeployment({ name }: ReadDeployment) {
          if (name === deploymentName && deploymentPresent) {
            return structuredClone(deployment);
          }
          if (name === gatewayName) {
            gatewayReads += 1;
          }
          throw stopResourceNotFound();
        },
        async deleteNamespacedDeployment(request: DeleteDeployment) {
          deletionCalls.push(request);
          deploymentPresent = false;
        },
      },
      networking: {
        readNamespacedNetworkPolicy: readAbsentStopResource,
      },
      objects: {
        read: readAbsentStopResource,
      },
    }),
  });

  // The first cleanup failure occurs after workload removal and must keep retirement retryable.
  await assert.rejects(driver.retireRevision(revision), /sandbox cleanup failed/);
  assert.equal(deploymentPresent, false);
  assert.deepEqual(deletionCalls, [
    {
      name: deploymentName,
      namespace,
      body: { preconditions: { uid: deployment.metadata.uid } },
    },
  ]);
  assert.equal(cleanupCalls.length, 1);
  assert.equal(gatewayReads, 0);

  // The absent-workload retry must run the required cleanup again instead of completing early.
  await driver.retireRevision(revision);
  assert.equal(deletionCalls.length, 1);
  assert.equal(cleanupCalls.length, 2);
  assert.ok(gatewayReads >= 1);
  for (const context of cleanupCalls) {
    assert.equal(context.namespace.id, revision.namespaceId);
    assert.equal(context.namespace.name, namespace);
    assert.deepEqual(context.revision, revision);
  }
}

export async function checkStopRetainsAgentStorage() {
  await checkAgentStorageCleanup("stop");
  await checkAgentStorageCleanup("retire");
}

async function checkAgentStorageCleanup(operation: "stop" | "retire") {
  const driver = createKubernetesComputeDriver(
    routedOptions({
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
      },
    }),
  );
  const agentId = "agent-stop-storage";
  const revisionId = "revision-stop-storage";
  const ownership = { namespaceId: tenant.id, agentId };
  const namespace = kubernetesNamespaceName(tenant.id);
  const gatewayName = "gateway-" + createHash("sha256").update(agentId).digest("hex").slice(0, 12);
  const revision = routedRevision(driver, {
    id: revisionId,
    revision: 2,
    agentId,
    harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
    harnessAuth: apiKeyAuth,
  });
  const namespaceReads = lifecycleNamespaceReads(driver, namespace, tenant.id);
  const gateway = driver["manifest"]("apps/v1", "Deployment", gatewayName, ownership, {
    name: namespace,
    plane: "execution",
  });
  gateway.metadata.uid = "gateway-uid";
  gateway.metadata.resourceVersion = "1";
  assert.ok(gateway.metadata.annotations);
  gateway.metadata.annotations["openclaw.dev/agent-revision-id"] = revisionId;
  const service = driver["service"](
    gatewayName,
    ownership,
    { name: namespace, plane: "execution" },
    {
      "app.kubernetes.io/name": gatewayName,
    },
  );
  service.metadata.resourceVersion = "2";
  if (operation === "stop") {
    service.metadata.uid = "service-uid";
  }
  const account = driver["manifest"]("v1", "ServiceAccount", gatewayName, ownership, {
    name: namespace,
    plane: "execution",
  });
  account.metadata.uid = "account-uid";
  account.metadata.resourceVersion = "3";
  const route = driver["gatewayRoute"](
    revision,
    ownership,
    { name: namespace, plane: "execution" },
    service,
  );
  route.metadata.uid = "route-uid";
  route.metadata.resourceVersion = "1";
  const privateClaim = driver["gatewayPrivateStateClaim"](agentId, ownership, {
    name: namespace,
    plane: "execution",
  });
  privateClaim.metadata.uid = "private-state-uid";
  const deletions: (
    | ["Deployment", DeleteDeployment]
    | ["Service", DeleteService]
    | ["ServiceAccount", DeleteServiceAccount]
    | ["PersistentVolumeClaim", DeleteClaim]
    | ["HTTPRoute", { spec: DeleteObject[0]; body: DeleteObject[6] }]
  )[] = [];
  let privateClaimDeleted = false;
  let serviceDeleted = false;
  let accountDeleted = false;
  let gatewayDeleted = false;
  let routeDeleted = false;
  let failServiceDelete = operation === "stop";
  let gatewayPodObservations = 0;
  const gatewayPod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: "stopped-gateway-pod",
      namespace,
      labels: {
        "openclaw.dev/namespace": tenant.id,
        "openclaw.dev/agent": agentId,
        "openclaw.dev/revision": revisionId,
        "openclaw.dev/workload-role": "gateway",
      },
    },
  };
  Object.assign(driver, {
    apiClients: Promise.resolve({
      apps: {
        async readNamespacedDeployment({ name }: ReadDeployment) {
          if (name !== gatewayName || gatewayDeleted) {
            throw stopResourceNotFound();
          }
          return structuredClone(gateway);
        },
        async deleteNamespacedDeployment(request: DeleteDeployment) {
          deletions.push(["Deployment", request]);
          gatewayDeleted = true;
        },
      },
      core: {
        async readNamespacedSecret() {
          throw Object.assign(new Error("Not found"), { statusCode: 404 });
        },
        ...namespaceReads,
        async listNamespacedPod() {
          assert.equal(gatewayDeleted, true);
          gatewayPodObservations += 1;
          const draining = operation === "stop" && gatewayPodObservations === 1;
          return {
            apiVersion: "v1",
            kind: "PodList",
            items: draining ? [structuredClone(gatewayPod)] : [],
          };
        },
        async readNamespacedService({ name }: ReadDeployment) {
          if (name !== gatewayName || serviceDeleted) {
            throw stopResourceNotFound();
          }
          return structuredClone(service);
        },
        async deleteNamespacedService(request: DeleteService) {
          deletions.push(["Service", request]);
          if (failServiceDelete) {
            failServiceDelete = false;
            throw Object.assign(new Error("service delete failed"), { code: 503 });
          }
          serviceDeleted = true;
        },
        async readNamespacedServiceAccount({ name }: ReadDeployment) {
          if (name !== gatewayName || accountDeleted) {
            throw stopResourceNotFound();
          }
          return structuredClone(account);
        },
        async deleteNamespacedServiceAccount(request: DeleteServiceAccount) {
          deletions.push(["ServiceAccount", request]);
          accountDeleted = true;
        },
        async readNamespacedPersistentVolumeClaim({ name }: ReadDeployment) {
          assert.equal(name, privateClaim.metadata.name);
          return structuredClone(privateClaim);
        },
        async deleteNamespacedPersistentVolumeClaim(request: DeleteClaim) {
          deletions.push(["PersistentVolumeClaim", request]);
          privateClaimDeleted = true;
        },
        readNamespacedConfigMap: readAbsentStopResource,
      },
      networking: {
        readNamespacedNetworkPolicy: readAbsentStopResource,
      },
      objects: {
        async read({ kind, metadata }: ReadObject) {
          if (routeDeleted || kind !== route.kind || metadata.name !== route.metadata.name) {
            throw stopResourceNotFound();
          }
          return structuredClone(route);
        },
        async delete(...[spec, , , , , , body]: DeleteObject) {
          deletions.push(["HTTPRoute", { spec, body }]);
          routeDeleted = true;
        },
      },
    }),
  });

  const deletedKinds = () => deletions.map(([kind]) => kind);
  const target = { name: gatewayName, namespace };
  const uidDelete = (uid: string) => ({ ...target, body: { preconditions: { uid } } });
  const serviceDelete = ["Service", uidDelete("service-uid")];
  const accountDelete = ["ServiceAccount", uidDelete("account-uid")];

  if (operation === "retire") {
    // Routing closes first, but a missing Service UID must leave all three named resources intact.
    await assert.rejects(
      driver.retireRevision(revision),
      /Service UID must be explicitly configured/u,
    );
    assert.deepEqual(deletedKinds(), ["HTTPRoute"]);

    service.metadata.uid = "service-uid";
    await driver.retireRevision(revision);
    assert.deepEqual(deletions.slice(1), [
      serviceDelete,
      accountDelete,
      ["Deployment", uidDelete("gateway-uid")],
    ]);
    assert.equal(privateClaimDeleted, false);
    return;
  }

  // A failed shared cleanup must retry after the exact route and Deployment are absent.
  await assert.rejects(driver.stopRevision(revision), /service delete failed/);
  assert.deepEqual(deletedKinds(), ["HTTPRoute", "Deployment", "Service"]);
  await driver.stopRevision(revision);
  const stopped = { uid: "gateway-uid", resourceVersion: "1" };
  assert.deepEqual(deletions.slice(1), [
    ["Deployment", { ...target, body: { preconditions: stopped } }],
    serviceDelete,
    serviceDelete,
    accountDelete,
  ]);
  assert.equal(gatewayPodObservations, 2);

  // The worker stops the published revision before retiring predecessors. A missing
  // gateway after stop does not make Agent-owned durable state revision garbage.
  const predecessor = { ...revision, id: "revision-stop-storage-predecessor", revision: 1 };
  await driver.retireRevision(predecessor);
  assert.equal(privateClaimDeleted, false, "stopping and retiring must retain native Agent state");
}

export async function checkStopPreservesReplacement(
  cutover: "already deployed" | "during Deployment deletion" | "during route deletion",
) {
  const driver = createKubernetesComputeDriver(routedOptions());
  const revision = routedRevision(driver, {
    harness: { id: "openclaw", version: "1.0.0", mode: "embedded" },
  });
  const namespace = kubernetesNamespaceName(tenant.id);
  const name = `gateway-${digest(revision.agentId)}`;
  const ownership = { namespaceId: tenant.id, agentId: revision.agentId };
  const namespaceResource = driver["manifest"]("v1", "Namespace", namespace, {
    namespaceId: tenant.id,
  });
  const gateway = driver["manifest"]("apps/v1", "Deployment", name, ownership, {
    name: namespace,
    plane: "execution",
  });
  assert.ok(gateway.metadata.annotations);
  gateway.metadata.annotations["openclaw.dev/agent-revision-id"] = revision.id;
  const service = driver["service"](
    name,
    ownership,
    { name: namespace, plane: "execution" },
    {
      "app.kubernetes.io/name": name,
    },
  );
  const account = driver["manifest"]("v1", "ServiceAccount", name, ownership, {
    name: namespace,
    plane: "execution",
  });
  const route = driver["gatewayRoute"](
    revision,
    ownership,
    { name: namespace, plane: "execution" },
    service,
  );
  const resources = new Map<string, ReturnType<KubernetesComputeDriver["manifest"]>>();
  for (const resource of [gateway, service, account, route]) {
    resource.metadata.uid = `${resource.kind}-uid`;
    resource.metadata.resourceVersion = "1";
    resources.set(resource.kind, resource);
  }
  const advance = (resource: ReturnType<KubernetesComputeDriver["manifest"]>) => {
    assert.ok(resource.metadata.annotations);
    resource.metadata.annotations["openclaw.dev/agent-revision-id"] = "replacement-revision";
    resource.metadata.resourceVersion = "2";
  };
  if (cutover === "already deployed") {
    // Activation applies the replacement Deployment before replacing the old route.
    advance(gateway);
  }
  let raced = false;
  const deletions: string[] = [];
  const read = (kind: string) => {
    const resource = resources.get(kind);
    if (resource === undefined) {
      throw stopResourceNotFound();
    }
    return structuredClone(resource);
  };
  const remove = (kind: string, body: DeleteDeployment["body"]) => {
    if (!raced && cutover === `during ${kind === "HTTPRoute" ? "route" : kind} deletion`) {
      // Server-side apply updates the revision without changing the object's UID.
      advance(gateway);
      if (kind === "HTTPRoute") {
        advance(route);
      }
      raced = true;
    }
    const resource = resources.get(kind);
    if (resource === undefined) {
      throw stopResourceNotFound();
    }
    for (const field of ["uid", "resourceVersion"] as const) {
      if (
        body?.preconditions?.[field] !== undefined &&
        body.preconditions[field] !== resource.metadata[field]
      ) {
        throw Object.assign(new Error("Deletion precondition conflict"), { code: 409 });
      }
    }
    resources.delete(kind);
    deletions.push(kind);
  };
  Object.assign(driver, {
    apiClients: Promise.resolve({
      core: {
        async listNamespace() {
          return { items: [namespaceResource] };
        },
        async readNamespace() {
          return structuredClone(namespaceResource);
        },
        async listNamespacedPod() {
          return { items: [] };
        },
        async readNamespacedService({ name }: ReadDeployment) {
          if (name !== service.metadata.name) {
            throw stopResourceNotFound();
          }
          return read("Service");
        },
        async readNamespacedServiceAccount() {
          return read("ServiceAccount");
        },
        readNamespacedConfigMap: readAbsentStopResource,
        readNamespacedSecret: readAbsentStopResource,
        async deleteNamespacedService({ body }: DeleteService) {
          remove("Service", body);
        },
        async deleteNamespacedServiceAccount({ body }: DeleteServiceAccount) {
          remove("ServiceAccount", body);
        },
      },
      apps: {
        async readNamespacedDeployment() {
          return read("Deployment");
        },
        async deleteNamespacedDeployment({ body }: DeleteDeployment) {
          remove("Deployment", body);
        },
      },
      networking: {
        async readNamespacedNetworkPolicy() {
          return read("NetworkPolicy");
        },
      },
      objects: {
        async read({ kind, metadata }: ReadObject) {
          if (kind !== route.kind || metadata.name !== route.metadata.name) {
            throw stopResourceNotFound();
          }
          return read("HTTPRoute");
        },
        async delete(...[, , , , , , body]: DeleteObject) {
          remove("HTTPRoute", body);
        },
      },
    }),
  });

  if (cutover !== "already deployed") {
    await assert.rejects(driver.stopRevision(revision), { code: 409 });
    assert.equal(raced, true);
  }
  await driver.stopRevision(revision);
  assert.equal(resources.get("Deployment"), gateway);
  assert.equal(resources.get("Service"), service);
  assert.equal(resources.get("ServiceAccount"), account);
  assert.equal(
    gateway.metadata.annotations["openclaw.dev/agent-revision-id"],
    "replacement-revision",
  );
  assert.deepEqual(deletions, cutover === "during route deletion" ? [] : ["HTTPRoute"]);
  assert.equal(resources.has("HTTPRoute"), cutover === "during route deletion");
}

export async function checkContainmentStopOrder() {
  const cleanupCalls: Parameters<SandboxCleanup>[0][] = [];
  const deletionCalls: DeleteDeployment[] = [];
  let deploymentPresent = true;
  let podObservations = 0;
  const sandboxDriver: SandboxDriver = {
    id: "sandbox-containment-only-stop",
    implementation: "test/containment-only",
    capability: "sandbox",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: ["networking"],
    async cleanup(context) {
      assert.equal(deploymentPresent, false);
      assert.ok(podObservations >= 2, "cleanup must wait for the exact workload Pod to terminate");
      cleanupCalls.push(context);
      if (cleanupCalls.length === 1) {
        throw new Error("sandbox cleanup failed");
      }
    },
  };
  const driver = new KubernetesComputeDriver(options(), { sandboxDriver });
  const revision = routedRevision(driver, {
    id: "revision-containment-stop",
    sandboxDriverId: sandboxDriver.id,
  });
  const { namespace, namespaceReads, deploymentName, deployment } = workloadFixture(
    driver,
    revision,
    "containment-stop-workload-uid",
  );
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: "containment-stop-workload-pod",
      namespace,
      labels: structuredClone(asRecord(asRecord(deployment.spec?.template)?.metadata)?.labels),
    },
  };
  Object.assign(driver, {
    apiClients: Promise.resolve({
      core: {
        ...absentStopResourceReads,
        ...namespaceReads,
        async listNamespacedPod(request: ListPods) {
          assert.ok(request.labelSelector);
          const selected = labelSelectorLabels(request.labelSelector);
          assert.equal(selected["openclaw.dev/namespace"], revision.namespaceId);
          assert.equal(selected["openclaw.dev/agent"], revision.agentId);
          assert.equal(selected["openclaw.dev/revision"], revision.id);
          if (selected["openclaw.dev/workload-role"] === "gateway") {
            return { apiVersion: "v1", kind: "PodList", items: [] };
          }
          assert.equal(selected["openclaw.dev/workload-role"], "agent");
          assert.equal(deploymentPresent, false);
          podObservations += 1;
          return {
            apiVersion: "v1",
            kind: "PodList",
            items: podObservations === 1 ? [structuredClone(pod)] : [],
          };
        },
      },
      apps: {
        async readNamespacedDeployment({ name }: ReadDeployment) {
          if (name === deploymentName && deploymentPresent) {
            return structuredClone(deployment);
          }
          throw stopResourceNotFound();
        },
        async deleteNamespacedDeployment(request: DeleteDeployment) {
          deletionCalls.push(request);
          deploymentPresent = false;
        },
      },
      objects: {},
    }),
  });

  // A cleanup failure leaves stop retryable after the Compute-owned workload is gone.
  await assert.rejects(driver.stopRevision(revision), /sandbox cleanup failed/);
  assert.deepEqual(deletionCalls, [
    {
      name: deploymentName,
      namespace,
      body: { preconditions: { uid: deployment.metadata.uid } },
    },
  ]);
  assert.equal(cleanupCalls.length, 1);

  // Retrying an absent workload must still invoke the selected Sandbox cleanup.
  await driver.stopRevision(revision);
  assert.equal(deletionCalls.length, 1);
  assert.equal(cleanupCalls.length, 2);
  assert.equal(podObservations, 3);
  for (const context of cleanupCalls) {
    assert.equal(context.namespace.id, revision.namespaceId);
    assert.equal(context.namespace.name, namespace);
    assert.deepEqual(context.revision, revision);
  }
}

// A dedicated revision whose Gateway and Agent Pods stay for `gatewayPodsLeft` and
function stopOrderFixture(
  id: string,
  gatewayListMetadata?: { continue: string; _continue: string; remainingItemCount: number },
) {
  const driver = new KubernetesComputeDriver(options());
  const revision = routedRevision(driver, { id });
  const { namespace, namespaceReads, deploymentName, deployment } = workloadFixture(
    driver,
    revision,
    "refused-stop-order-agent-uid",
  );
  const gatewayPod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: "refused-stop-order-gateway-pod",
      namespace,
      labels: {
        "openclaw.dev/namespace": revision.namespaceId,
        "openclaw.dev/agent": revision.agentId,
        "openclaw.dev/revision": revision.id,
        "openclaw.dev/workload-role": "gateway",
      },
    },
  };
  const agentPod = structuredClone(gatewayPod);
  agentPod.metadata.name = "refused-stop-order-agent-pod";
  agentPod.metadata.labels["openclaw.dev/workload-role"] = "agent";
  const events: string[] = [];
  const podLists: ListPods[] = [];
  const fixture = {
    events,
    podLists,
    deploymentPresent: true,
    gatewayPodsLeft: 0,
    agentPodsLeft: 0,
    otherRevisionPod: false,
    gatewayReads: 0,
  };
  Object.assign(driver, {
    apiClients: Promise.resolve({
      core: {
        ...absentStopResourceReads,
        ...namespaceReads,
        async listNamespacedPod(request: ListPods) {
          const role = labelSelectorLabels(request.labelSelector ?? "")[
            "openclaw.dev/workload-role"
          ];
          fixture.events.push(`list ${role} Pods`);
          podLists.push(request);
          if (role === "gateway" && fixture.gatewayPodsLeft > 0) {
            fixture.gatewayPodsLeft -= 1;
            return { apiVersion: "v1", kind: "PodList", items: [structuredClone(gatewayPod)] };
          }
          if (role === "agent" && fixture.agentPodsLeft > 0) {
            fixture.agentPodsLeft -= 1;
            const pod = structuredClone(agentPod);
            if (fixture.otherRevisionPod) {
              pod.metadata.labels["openclaw.dev/revision"] = "another-revision";
            }
            return { apiVersion: "v1", kind: "PodList", items: [pod] };
          }
          return {
            apiVersion: "v1",
            kind: "PodList",
            items: [],
            ...(role === "gateway" && gatewayListMetadata !== undefined
              ? { metadata: gatewayListMetadata }
              : {}),
          };
        },
      },
      apps: {
        async readNamespacedDeployment({ name }: ReadDeployment) {
          if (name.startsWith("gateway-")) {
            fixture.gatewayReads += 1;
          }
          if (name === deploymentName && fixture.deploymentPresent) {
            return structuredClone(deployment);
          }
          throw stopResourceNotFound();
        },
        async deleteNamespacedDeployment({ name }: DeleteDeployment) {
          assert.equal(name, deploymentName);
          fixture.events.push("delete Agent Deployment");
          fixture.deploymentPresent = false;
        },
      },
      objects: {},
    }),
  });

  return Object.assign(fixture, { driver, revision });
}

// The termination wait refuses a listed Pod outside its selector at once instead of waiting
export async function checkForeignWorkloadPodRefusal() {
  const fixture = stopOrderFixture("revision-other-revision-pod");
  const { driver, revision } = fixture;
  fixture.agentPodsLeft = 2;
  fixture.otherRevisionPod = true;
  await assert.rejects(
    driver.stopRevision(revision),
    /Refusing an ambiguous AgentRevision workload Pod\./u,
  );
  assert.deepEqual(fixture.events, [
    "list gateway Pods",
    "delete Agent Deployment",
    "list agent Pods",
  ]);
}

function gatewayPodListControls(caller: "stop" | "images") {
  const id = "revision-incomplete-gateway-pod-list";
  const metadata = { continue: "", _continue: "", remainingItemCount: 0 };
  const complete = stopOrderFixture(id, metadata);
  const incomplete = stopOrderFixture(id, { ...metadata, _continue: "gateway-next-page" });
  const { namespaceId, agentId } = complete.revision;
  const prefix = caller === "stop" ? `openclaw.dev/namespace=${namespaceId},` : "";
  const selector = `${prefix}openclaw.dev/agent=${agentId},openclaw.dev/revision=${id}`;
  const request = (role: "gateway" | "agent") => ({
    namespace: kubernetesNamespaceName(namespaceId),
    labelSelector: `${selector},openclaw.dev/workload-role=${role}`,
    timeoutSeconds: 10,
  });
  return { incomplete, complete, gateway: request("gateway"), agent: request("agent") };
}

function dependencyUnavailable(message: string) {
  return (error: unknown) =>
    error instanceof DependencyUnavailableError && error.message === message;
}

export async function checkIncompleteGatewayPodListOnStop() {
  const { incomplete, complete, gateway, agent } = gatewayPodListControls("stop");
  await assert.rejects(
    incomplete.driver.stopRevision(incomplete.revision),
    dependencyUnavailable("The Kubernetes client returned an invalid workload Pod list."),
  );
  assert.deepEqual(incomplete.events, ["list gateway Pods"]);
  assert.deepEqual(incomplete.podLists, [gateway]);
  assert.equal(incomplete.deploymentPresent, true);

  await complete.driver.stopRevision(complete.revision);
  assert.deepEqual(complete.events, [
    "list gateway Pods",
    "delete Agent Deployment",
    "list agent Pods",
  ]);
  assert.deepEqual(complete.podLists, [gateway, agent]);
  assert.equal(complete.deploymentPresent, false);
}

export async function checkIncompleteGatewayPodListOnImageRead() {
  const { incomplete, complete, gateway, agent } = gatewayPodListControls("images");
  await assert.rejects(
    incomplete.driver.getRuntimeImages(incomplete.revision),
    dependencyUnavailable("The Kubernetes client returned an invalid Pod list."),
  );
  assert.deepEqual(incomplete.events, ["list gateway Pods"]);
  assert.deepEqual(incomplete.podLists, [gateway]);

  assert.deepEqual(await complete.driver.getRuntimeImages(complete.revision), []);
  assert.deepEqual(complete.events, ["list gateway Pods", "list agent Pods"]);
  assert.deepEqual(complete.podLists, [gateway, agent]);
}

export async function checkRefusedCandidateStopOrder() {
  // Finding 1025: a yielding (refused-candidate) stop deletes the Agent Deployment before it
  // waits for the Gateway's Pods, so a yield there leaves no Harness running until the retry.
  // Any other stop drains the Gateway into the running Harness first.
  const fixture = stopOrderFixture("revision-refused-stop-order");
  const { driver, revision } = fixture;
  // Other Work is waiting, so the refused candidate's stop yields at the Gateway wait, after
  // the Harness's deletion was issued.
  fixture.gatewayPodsLeft = 1;
  await assert.rejects(
    withComputeWorkWaiting(
      async () => true,
      () => withYieldingComputeStop(() => driver.stopRevision(revision)),
    ),
    (error) => error instanceof ComputeStopYieldedError && /still terminating/u.test(error.message),
  );
  assert.deepEqual(fixture.events, [
    "delete Agent Deployment",
    "list agent Pods",
    "list gateway Pods",
  ]);
  assert.equal(fixture.deploymentPresent, false);

  // Any other stop drains the Gateway before it deletes the Harness, and does not yield.
  fixture.events = [];
  fixture.deploymentPresent = true;
  fixture.gatewayPodsLeft = 1;
  await withComputeWorkWaiting(
    async () => true,
    () => driver.stopRevision(revision),
  );
  assert.deepEqual(fixture.events, [
    "list gateway Pods",
    "list gateway Pods",
    "delete Agent Deployment",
    "list agent Pods",
  ]);
}

export async function checkGatewayDrainYield() {
  // Finding 1088: an ordinary stop held the serial worker for the Gateway's whole drain (up to
  // about 340 s). Under withYieldingGatewayDrain only that wait yields; the stop keeps its order,
  // so the Harness the Gateway drains into runs until a retry sees the Gateway's Pods gone.
  const fixture = stopOrderFixture("revision-ordinary-stop-yield");
  const { driver, revision } = fixture;
  const stop = (waiting: boolean) =>
    withComputeWorkWaiting(
      async () => waiting,
      () => withYieldingGatewayDrain(() => driver.stopRevision(revision)),
    );
  const yielded = (error: unknown) =>
    error instanceof ComputeStopYieldedError && /still terminating/u.test(error.message);

  // Other Work is waiting: the Gateway is removed, one observation still lists its Pod, and the
  // stop yields before it touches the Harness.
  fixture.gatewayPodsLeft = 2;
  await assert.rejects(stop(true), yielded);
  assert.deepEqual(fixture.events, ["list gateway Pods"]);
  assert.equal(fixture.deploymentPresent, true);
  const firstReads = fixture.gatewayReads;
  assert.ok(firstReads > 0, "the stop removes the Gateway");

  // A retry repeats the idempotent removal and yields again while the Gateway still drains.
  fixture.events = [];
  await assert.rejects(stop(true), yielded);
  assert.deepEqual(fixture.events, ["list gateway Pods"]);
  assert.equal(fixture.gatewayReads, 2 * firstReads);
  assert.equal(fixture.deploymentPresent, true);

  // Once the Gateway's Pods are gone the retry deletes the Harness. Its own wait never yields,
  // even with Work waiting, so the stop completes.
  fixture.events = [];
  fixture.agentPodsLeft = 1;
  await stop(true);
  assert.deepEqual(fixture.events, [
    "list gateway Pods",
    "delete Agent Deployment",
    "list agent Pods",
    "list agent Pods",
  ]);
  assert.equal(fixture.deploymentPresent, false);

  // With nothing waiting, the drain is awaited in the same pass, as before.
  fixture.events = [];
  fixture.deploymentPresent = true;
  fixture.gatewayPodsLeft = 1;
  await stop(false);
  assert.deepEqual(fixture.events, [
    "list gateway Pods",
    "list gateway Pods",
    "delete Agent Deployment",
    "list agent Pods",
  ]);

  // A refused candidate's stop still yields on its Harness's wait too.
  fixture.events = [];
  fixture.deploymentPresent = true;
  fixture.agentPodsLeft = 1;
  await assert.rejects(
    withComputeWorkWaiting(
      async () => true,
      () => withYieldingComputeStop(() => driver.stopRevision(revision)),
    ),
    yielded,
  );
  assert.deepEqual(fixture.events, ["delete Agent Deployment", "list agent Pods"]);
}

export async function checkCredentialSourceCleanupOrder() {
  const events: string[] = [];
  let rejectCleanup = true;
  const forbidden = (message: string): never => {
    events.push(message);
    assert.fail(message);
  };
  const sandboxDriver: SandboxDriver = {
    id: "sandbox-credential-stop",
    implementation: "test/provider-owned",
    capability: "sandbox",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: ["networking", "filesystem", "process"],
    async provisionHarness() {
      return forbidden("stop and retirement must not provision a Harness workload");
    },
    async cleanup({ revision }) {
      if (rejectCleanup) {
        rejectCleanup = false;
        events.push(`cleanup rejected: ${revision?.id}`);
        throw new Error("sandbox cleanup failed");
      }
      events.push(`cleanup succeeded: ${revision?.id}`);
    },
  };
  const unexpected = (method: string) => async () =>
    forbidden(`stop and retirement must not call Credential Gateway ${method}`);
  const credentialGatewayDriver = {
    id: "credential-gateway-stop",
    implementation: "test/credential-gateway",
    capability: "credential_gateway",
    attachForRevision: unexpected("attachForRevision"),
    attachmentStatus: unexpected("attachmentStatus"),
    withdraw: unexpected("withdraw"),
    removeSource: unexpected("removeSource"),
  };
  // Compute selects only the Sandbox. Keep the legacy decoy to catch any accidental direct call.
  const selection = { sandboxDriver, credentialGatewayDriver };
  const driver = new KubernetesComputeDriver(options(), selection);
  const harnessAuth = {
    method: "credential_source",
    sourceId: "cs_00000000-0000-4000-8000-000000000146",
    credentialGatewayId: credentialGatewayDriver.id,
    sourceType: "openai",
    loginMode: "api_key",
  };
  const revision = routedRevision(driver, {
    id: "revision-credential-stop",
    sandboxDriverId: sandboxDriver.id,
    harnessAuth,
  });
  const namespace = kubernetesNamespaceName(revision.namespaceId);
  Object.assign(driver, {
    apiClients: Promise.resolve({
      core: {
        ...absentStopResourceReads,
        ...lifecycleNamespaceReads(driver, namespace, revision.namespaceId),
        readNamespacedPersistentVolumeClaim: readAbsentStopResource,
        async listNamespacedPod({ labelSelector }: ListPods) {
          assert.ok(labelSelector);
          if (labelSelectorLabels(labelSelector)["openclaw.dev/workload-role"] === "agent") {
            events.push("list agent Pods");
          }
          return { apiVersion: "v1", kind: "PodList", items: [] };
        },
      },
      apps: { readNamespacedDeployment: readAbsentStopResource },
      networking: { readNamespacedNetworkPolicy: readAbsentStopResource },
      objects: { read: readAbsentStopResource },
    }),
  });

  await assert.rejects(driver.stopRevision(revision), /sandbox cleanup failed/);
  assert.deepEqual(events.splice(0), [`cleanup rejected: ${revision.id}`]);

  const completed = [`cleanup succeeded: ${revision.id}`, "list agent Pods"];
  await driver.stopRevision(revision);
  assert.deepEqual(events.splice(0), completed);
  await driver.retireRevision(revision);
  assert.deepEqual(events, completed);
}

export async function checkProviderStopTermination() {
  let cleanupComplete = false;
  let podObservations = 0;
  let failCleanup = false;
  const cleanupFailure = new SandboxGatewayUnavailableError(
    "OpenShell GetSandbox failed with gRPC status 14.",
  );
  const sandboxDriver: SandboxDriver = {
    id: "sandbox-provider-stop",
    implementation: "test/provider-owned",
    capability: "sandbox",
    supportsHarnessExecutionMode: DEDICATED_OPENCLAW_SUPPORT,
    facets: ["process"],
    async provisionHarness() {
      assert.fail("stop must not provision a Harness workload");
    },
    async cleanup() {
      if (failCleanup) {
        throw cleanupFailure;
      }
      cleanupComplete = true;
    },
  };
  const driver = new KubernetesComputeDriver(options(), { sandboxDriver });
  const revision = routedRevision(driver, {
    id: "revision-provider-stop",
    sandboxDriverId: sandboxDriver.id,
  });
  const namespace = kubernetesNamespaceName(revision.namespaceId);
  const namespaceReads = lifecycleNamespaceReads(driver, namespace, revision.namespaceId);
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: {
      name: "provider-stop-workload-pod",
      namespace,
      labels: {
        "openclaw.dev/namespace": revision.namespaceId,
        "openclaw.dev/agent": revision.agentId,
        "openclaw.dev/revision": revision.id,
        "openclaw.dev/workload-role": "agent",
      },
    },
  };
  Object.assign(driver, {
    apiClients: Promise.resolve({
      core: {
        ...absentStopResourceReads,
        ...namespaceReads,
        async listNamespacedPod(request: ListPods) {
          assert.ok(request.labelSelector);
          const selected = labelSelectorLabels(request.labelSelector);
          if (selected["openclaw.dev/workload-role"] === "gateway") {
            return { apiVersion: "v1", kind: "PodList", items: [] };
          }
          assert.equal(cleanupComplete, true);
          podObservations += 1;
          return {
            apiVersion: "v1",
            kind: "PodList",
            items: podObservations === 1 ? [structuredClone(pod)] : [],
          };
        },
      },
      apps: {
        readNamespacedDeployment: readAbsentStopResource,
      },
      objects: {},
    }),
  });

  await driver.stopRevision(revision);
  assert.equal(cleanupComplete, true);
  assert.equal(podObservations, 2);

  // Other Work waiting ends a yielding stop's wait after one observation of a live Pod; the
  // caller retries the stop (finding 1022). Any other stop keeps waiting for termination.
  const waiting = async () => true;
  podObservations = 0;
  await assert.rejects(
    withComputeWorkWaiting(waiting, () =>
      withYieldingComputeStop(() => driver.stopRevision(revision)),
    ),
    (error) => error instanceof ComputeStopYieldedError && /still terminating/u.test(error.message),
  );
  assert.equal(podObservations, 1);
  podObservations = 0;
  await withComputeWorkWaiting(waiting, () => driver.stopRevision(revision));
  assert.equal(podObservations, 2);
  // With nothing waiting, a yielding stop waits too.
  podObservations = 0;
  await withComputeWorkWaiting(
    async () => false,
    () => withYieldingComputeStop(() => driver.stopRevision(revision)),
  );
  assert.equal(podObservations, 2);

  // Finding 2040: a gateway that does not answer the Sandbox cleanup reaches the worker as the
  // same error, so an exclusive predecessor's stop waits for the gateway in the revision pass.
  cleanupComplete = false;
  failCleanup = true;
  await assert.rejects(driver.stopRevision(revision), (error) => error === cleanupFailure);
  assert.equal(cleanupComplete, false);
}

type HarnessAnswer = "setup" | "serving" | "failed" | "error";

/**
 * An OpenShell Sandbox kills its workload as soon as its Pod is stopped. A Harness killed in
 * Doctor or workspace setup leaves the workspace node state locked for every later version, so an
 * ordinary stop lets a starting Harness finish first. The stop reads the real OpenShell status
 * through a fake gateway: a Harness that is still setting up exposes nothing, so the gateway
 * answers its readiness read "unavailable" and its status path 502.
 */
function startingOpenShellHarnessStop(harnessId: "codex" | "openclaw" = "codex") {
  let answers: HarnessAnswer[] = [];
  const events: string[] = [];
  const sandbox = openShellDriver({
    async getService(_workspace, name) {
      return {
        sandbox: name,
        name: "",
        targetPort: 18_790,
        authorizationMode: "SERVICE_AUTHORIZATION_MODE_BEARER_PASSTHROUGH",
        advertisedUrl: "https://harness.openshell.localhost",
        url: "https://harness.openshell.localhost",
      };
    },
    async serviceCodexReadinessStatus(_url, bearer) {
      assert.equal(bearer, "test-transport");
      const answer = answers.shift() ?? assert.fail("unexpected Harness status read");
      events.push(`status ${answer}`);
      if (answer === "error") {
        throw new Error("OpenShell did not answer");
      }
      return answer === "serving" ? "serving" : "unavailable";
    },
    async serviceWebSocketHandshake(_url, bearer) {
      assert.equal(bearer, "test-transport");
      // A dedicated OpenClaw worker whose Agent Gateway is gone never completes the handshake.
      events.push("status setup");
      return false;
    },
    async getServiceDocument() {
      return events.at(-1) === "status failed"
        ? { status: 200, json: { runtimeFailure: { code: "RUNTIME_STARTUP_FAILED" } } }
        : { status: 502 };
    },
  });
  Object.assign(sandbox, {
    async cleanup() {
      events.push("cleanup");
    },
  });
  const driver = new KubernetesComputeDriver(
    options({
      runtime: { transportSecretPrefix: "transport", gatewayStorageClassName: "local-path" },
    }),
    { sandboxDriver: sandbox },
  );
  const admitted = routedRevision(driver, {
    id: "revision-starting-harness-stop",
    sandboxDriverId: sandbox.id,
  });
  const revision = { ...admitted, harness: { ...admitted.harness, id: harnessId } };
  const namespace = kubernetesNamespaceName(revision.namespaceId);
  // The Agent transport token is read from its owned Secret, as Compute stores it.
  type OwnedManifests = {
    manifest(
      apiVersion: string,
      kind: "Secret",
      name: string,
      ownership: { namespaceId: string; agentId: string },
      namespace: { name: string; plane: "control" },
    ): { metadata: { name: string } };
  };
  const transport = (driver as unknown as OwnedManifests).manifest(
    "v1",
    "Secret",
    `transport-${createHash("sha256").update(revision.agentId).digest("hex").slice(0, 12)}`,
    { namespaceId: revision.namespaceId, agentId: revision.agentId },
    { name: namespace, plane: "control" },
  );
  Object.assign(driver, {
    apiClients: Promise.resolve({
      core: {
        ...absentStopResourceReads,
        ...lifecycleNamespaceReads(driver, namespace, revision.namespaceId),
        async readNamespacedSecret({ name }: { name: string }) {
          if (name !== transport.metadata.name) {
            throw stopResourceNotFound();
          }
          return {
            ...transport,
            type: "Opaque",
            metadata: { ...transport.metadata, uid: "transport-uid", resourceVersion: "1" },
            data: { "app-server-token": Buffer.from("test-transport").toString("base64") },
          };
        },
        async listNamespacedPod() {
          return { apiVersion: "v1", kind: "PodList", items: [] };
        },
      },
      apps: { readNamespacedDeployment: readAbsentStopResource },
      networking: { readNamespacedNetworkPolicy: readAbsentStopResource },
      objects: {},
    }),
  });
  const stop = (waiting = false) =>
    withComputeWorkWaiting(
      async () => waiting,
      () => withYieldingGatewayDrain(() => driver.stopRevision(revision)),
    );
  const run = async (next: HarnessAnswer[], operation: () => Promise<void> = stop) => {
    answers = next;
    events.length = 0;
    await operation();
    assert.deepEqual(answers, [], "every planned status read happens");
    return [...events];
  };
  const yields = async (next: HarnessAnswer[]) => {
    answers = next;
    events.length = 0;
    await assert.rejects(
      stop(true),
      (error) => error instanceof ComputeStopYieldedError && /still starting/u.test(error.message),
    );
    assert.deepEqual(answers, [], "every planned status read happens");
    return [...events];
  };
  return { driver, revision, run, stop, yields };
}

export async function checkStartingHarnessStopWaitsForServing() {
  const { run } = startingOpenShellHarnessStop();
  // The Sandbox is deleted only once its Harness has finished setup and serves.
  assert.deepEqual(await run(["setup", "setup", "serving"]), [
    "status setup",
    "status setup",
    "status serving",
    "cleanup",
  ]);
}

export async function checkFailedHarnessStopEndsWait() {
  const { run } = startingOpenShellHarnessStop();
  // A Harness that holds a startup failure has ended its setup: it is stopped then.
  assert.deepEqual(await run(["setup", "failed"]), ["status setup", "status failed", "cleanup"]);
}

export async function checkServingHarnessStopsAtOnce() {
  const { run } = startingOpenShellHarnessStop();
  assert.deepEqual(await run(["serving"]), ["status serving", "cleanup"]);
}

export async function checkUnreadHarnessStopsAtOnce() {
  const { run } = startingOpenShellHarnessStop();
  // A status read that fails is no reason to hold the stop.
  assert.deepEqual(await run(["error"]), ["status error", "cleanup"]);
}

export async function checkStartingHarnessStopYields() {
  const { run, stop, yields } = startingOpenShellHarnessStop();
  // The wait does not hold the serial worker: with other Work due, the stop yields before it
  // deletes anything, and the retry deletes the Sandbox once the Harness serves.
  assert.deepEqual(await yields(["setup"]), ["status setup"]);
  assert.deepEqual(await run(["serving"], () => stop(true)), ["status serving", "cleanup"]);
}

export async function checkStartingHarnessStopBound() {
  const { run, stop, yields } = startingOpenShellHarnessStop();
  // The wait is bounded across yielded passes: 120 s after the first starting read, the Sandbox
  // is deleted as before, though its Harness is still starting.
  mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  try {
    assert.deepEqual(await yields(["setup"]), ["status setup"]);
    mock.timers.setTime(1_000_000 + 119_000);
    assert.deepEqual(await yields(["setup"]), ["status setup"]);
    mock.timers.setTime(1_000_000 + 120_000);
    assert.deepEqual(await run(["setup"], () => stop(true)), ["status setup", "cleanup"]);
  } finally {
    mock.timers.reset();
  }
}

export async function checkNativeHarnessStopsAtOnce() {
  const { run, stop } = startingOpenShellHarnessStop("openclaw");
  // A dedicated OpenClaw worker serves once its node enrolls with the Agent Gateway, which the
  // stop has already deleted, so its status cannot leave starting: the stop does not read it.
  assert.deepEqual(await run([], () => stop(true)), ["cleanup"]);
  assert.deepEqual(await run([]), ["cleanup"]);
}

export async function checkOtherHarnessStopsDoNotWait() {
  const { driver, revision, run } = startingOpenShellHarnessStop();
  // Deleting the Agent retires its revision and removes the workspace, and a refused candidate
  // must stop at once: neither reads the Harness status.
  assert.deepEqual(await run([], () => driver.retireRevision(revision)), ["cleanup"]);
  assert.deepEqual(
    await run([], () => withYieldingComputeStop(() => driver.stopRevision(revision))),
    ["cleanup"],
  );
}

export function registerRevisionStopCases(test: typeof import("node:test").test) {
  test(
    "stopping a Kubernetes revision and retiring its predecessor retains Agent storage",
    checkStopRetainsAgentStorage,
  );

  for (const cutover of [
    "already deployed",
    "during Deployment deletion",
    "during route deletion",
  ] as const) {
    test(`stopping a predecessor preserves its replacement ${cutover}`, () =>
      checkStopPreservesReplacement(cutover));
  }

  test(
    "stop and retirement check both namespaces before cleaning up a separate Gateway",
    checkRevisionStopNamespaceOwnership,
  );

  test(
    "stopping a containment-only Kubernetes revision removes its workload before Sandbox cleanup",
    checkContainmentStopOrder,
  );

  // The termination wait refuses a listed Pod outside its selector at once instead of waiting
  // for it to end (finding 1581). The Pod would be gone after two polls, so a wait that accepts
  // it finishes the stop instead.
  test(
    "a workload termination wait refuses a Pod of another revision",
    checkForeignWorkloadPodRefusal,
  );

  test(
    "an ordinary stop leaves the Agent Deployment intact on an incomplete empty Gateway Pod list",
    checkIncompleteGatewayPodListOnStop,
  );

  test(
    "a runtime image read refuses an incomplete empty Gateway Pod list before listing Agent Pods",
    checkIncompleteGatewayPodListOnImageRead,
  );

  test(
    "a refused candidate's stop deletes its Harness before the Gateway drains",
    checkRefusedCandidateStopOrder,
  );

  test(
    "an Agent stop's Gateway drain yields to due work and keeps the Harness until it ends",
    checkGatewayDrainYield,
  );

  test(
    "stopping a provider-owned Kubernetes revision waits for Sandbox workload termination",
    checkProviderStopTermination,
  );

  test(
    "an ordinary stop lets a starting OpenShell Harness finish before its Sandbox is deleted",
    checkStartingHarnessStopWaitsForServing,
  );

  test(
    "an ordinary stop deletes an OpenShell Harness once it reports a held startup failure",
    checkFailedHarnessStopEndsWait,
  );

  test(
    "an ordinary stop deletes a serving OpenShell Harness at once",
    checkServingHarnessStopsAtOnce,
  );

  test(
    "a failed OpenShell Harness status read does not hold an ordinary stop",
    checkUnreadHarnessStopsAtOnce,
  );

  test(
    "the wait for a starting OpenShell Harness yields to due work",
    checkStartingHarnessStopYields,
  );

  test(
    "the wait for a starting OpenShell Harness ends 120 s after its first starting read",
    checkStartingHarnessStopBound,
  );

  test(
    "deleting an Agent and stopping a refused candidate do not wait for a starting Harness",
    checkOtherHarnessStopsDoNotWait,
  );

  test(
    "an ordinary stop deletes a dedicated OpenClaw worker's Sandbox without waiting for its Harness",
    checkNativeHarnessStopsAtOnce,
  );

  test(
    "stop and retirement end credential-source access through Sandbox cleanup",
    checkCredentialSourceCleanupOrder,
  );
}
