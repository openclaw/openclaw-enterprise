import {
  startupSource,
  embeddedAuth,
  authContext,
} from "../helpers/kubernetes-routed-scenarios.mjs";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";

import {
  KubernetesComputeDriver,
  kubernetesNamespaceName,
  type KubernetesComputeDriverOptions,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import type {
  AgentRevision,
  ComputeRevisionContext,
  Namespace,
} from "../../packages/contracts/src/index.ts";
import {
  kubernetesList,
  kubernetesNotFound,
  persistedKubernetesObject,
  startKubernetesSdkApi,
  type KubernetesSdkResponse,
} from "../helpers/kubernetes-sdk-api.ts";
import {
  readyServiceEndpointSliceList,
  singleReplicaReadyDeploymentStatus,
} from "./kubernetes-gateway-readiness-fixture.ts";

import { registerAppliedManifestCases } from "./kubernetes-applied-manifest-cases.ts";
import { registerSealedNamespacePolicyCase } from "./kubernetes-namespace-policy-case.ts";
import { registerKubernetesOwnershipRoutingCases } from "./kubernetes-ownership-routing-cases.ts";

type LifecyclePhase = "ensure" | "prepare" | "stop";
type ResourceMethod = "GET" | "POST" | "PATCH" | "DELETE";
type FixtureResource = {
  kind: string;
  methods: Partial<Record<LifecyclePhase, readonly ResourceMethod[]>>;
};

type WireRecord = Record<string, unknown>;
type StoredResource = WireRecord & {
  metadata: WireRecord & { name: string; uid: string; resourceVersion: string };
};

const tenant: Namespace = {
  id: "ns_00000000-0000-4000-8000-000000000001",
  name: "Ownership conformance",
  status: "provisioning",
  createdAt: "2026-08-18T00:00:00.000Z",
};
const agentId = "agt_00000000-0000-4000-8000-000000000001";
const revisionId = "rev_00000000-0000-4000-8000-000000000001";
const servicePrincipalId = "service-principal-ownership";
const agentDigest = createHash("sha256").update(agentId).digest("hex").slice(0, 12);
const revisionDigest = createHash("sha256").update(revisionId).digest("hex").slice(0, 12);
const gatewayName = `gateway-${agentDigest}`;
const namespace = kubernetesNamespaceName(tenant.id);
const namespacePath = `/api/v1/namespaces/${namespace}`;
const appPaths = `/apis/apps/v1/namespaces/${namespace}`;
const policyPaths = `/apis/networking.k8s.io/v1/namespaces/${namespace}/networkpolicies`;
const endpointsPath = `/apis/discovery.k8s.io/v1/namespaces/${namespace}/endpointslices`;
const deploymentPath = `${appPaths}/deployments/${gatewayName}`;
const servicePath = `${namespacePath}/services/${gatewayName}`;
const configMapPath = `${namespacePath}/configmaps/${gatewayName}-rev-${revisionDigest}`;
const secretsPath = `${namespacePath}/secrets`;
const gatewaySecretName = `gateway-secrets-${agentDigest}-${revisionDigest}`;
const gatewaySecretPath = `${secretsPath}/${gatewaySecretName}`;
const browserSecretName = `browser-delegation-${agentDigest}-${revisionDigest}`;
const browserSecretPath = `${secretsPath}/${browserSecretName}`;

const gatewayImage = "openclaw-enterprise/gateway-fixture:local";

function asRecord(value: unknown): WireRecord {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as WireRecord;
}

function wireWrite(value: WireRecord, path: string, previous?: StoredResource): StoredResource {
  const metadata = asRecord(value.metadata);
  const name = path.split("/").at(-1);
  assert.ok(name);
  assert.equal(metadata.name, name);
  if (path !== namespacePath) {
    assert.equal(metadata.namespace, namespace);
  }
  return persistedKubernetesObject(
    { ...value, metadata: { ...metadata, name } },
    previous?.metadata.uid ?? randomUUID(),
    String(Number(previous?.metadata.resourceVersion ?? "0") + 1),
  );
}

function withForeignAgent(
  resource: StoredResource,
  field: "labels" | "annotations",
  key: string,
): StoredResource {
  return {
    ...resource,
    metadata: {
      ...resource.metadata,
      [field]: { ...asRecord(resource.metadata[field]), [key]: "foreign-agent" },
    },
  };
}

function admittedRevision(driver: KubernetesComputeDriver): {
  revision: AgentRevision;
  context: ComputeRevisionContext;
} {
  const harnessAuth = embeddedAuth;
  const context = authContext({ harnessAuth });
  const configuration = {
    agents: { defaults: { model: "openai/fixture-model" } },
    logging: { level: "info", consoleLevel: "info", consoleStyle: "json" },
    diagnostics: { otel: { logs: false } },
    gateway: {
      trustedProxies: ["10.42.0.0/16"],
      allowRealIpFallback: true,
      auth: {
        mode: "trusted-proxy",
        trustedProxy: {
          userHeader: "x-occ-identity",
          allowUsers: ["occ-workspace-files"],
        },
        identityScopes: { "occ-workspace-files": ["operator.admin"] },
      },
    },
  };
  const harness = { id: "openclaw", version: "1.0.0", mode: "embedded", overrides: {} } as const;
  const revision: AgentRevision = {
    id: revisionId,
    namespaceId: tenant.id,
    agentId,
    development: true,
    revision: 1,
    backendId: null,
    configurationId: "cfg_00000000-0000-4000-8000-000000000009",
    configurationKind: "agent",
    configurationGeneration: 1,
    configuration,
    gatewayManagedMode: false,
    harness: {
      ...harness,
      configuration: driver.resolveHarnessConfiguration(harness, harnessAuth, configuration),
    },
    harnessAuth,
    credentialSources: [startupSource],
    compute: { id: driver.id, implementation: driver.implementation },
    servicePrincipalId,
    createdAt: tenant.createdAt,
  };
  const admission = driver.admitRevision(revision);
  return {
    revision: {
      ...revision,
      compute: { ...revision.compute, ...(admission === undefined ? {} : { admission }) },
    },
    context,
  };
}

// The test owns the HTTPS origin and the wire observations. The actual Kubernetes
// SDK reads and writes them through the Driver's configured kubeconfig.
async function ownershipLifecycleFixture(t: TestContext, name: string) {
  const objects = new Map<string, StoredResource>();
  let serviceReadinessLabel: "owned" | "foreign" = "owned";
  let phase: LifecyclePhase = "ensure";
  const namespacePolicy = {
    kind: "NetworkPolicy",
    methods: { ensure: ["GET", "PATCH"], prepare: ["GET"] },
  } satisfies FixtureResource;
  const resources = new Map<string, FixtureResource>([
    [
      namespacePath,
      {
        kind: "Namespace",
        methods: { ensure: ["GET", "PATCH"], prepare: ["GET"], stop: ["GET"] },
      },
    ],
    [
      `${namespacePath}/resourcequotas/openclaw-quota`,
      { kind: "ResourceQuota", methods: { ensure: ["GET", "PATCH"] } },
    ],
    [
      `${namespacePath}/limitranges/openclaw-limits`,
      { kind: "LimitRange", methods: { ensure: ["GET", "PATCH"] } },
    ],
    [`${policyPaths}/default-deny`, namespacePolicy],
    [`${policyPaths}/allow-dns`, namespacePolicy],
    [`${policyPaths}/allow-gateway-ingress`, namespacePolicy],
    [
      `${policyPaths}/allow-gateway-channels-${agentDigest}`,
      { kind: "NetworkPolicy", methods: { prepare: ["GET"] } },
    ],
    [
      `${namespacePath}/serviceaccounts/agent-${agentDigest}`,
      { kind: "ServiceAccount", methods: { prepare: ["GET", "PATCH"] } },
    ],
    [
      `${namespacePath}/serviceaccounts/${gatewayName}`,
      { kind: "ServiceAccount", methods: { stop: ["GET"] } },
    ],
    [
      `${namespacePath}/configmaps/harness-trust-${agentDigest}-rev-${revisionDigest}`,
      { kind: "ConfigMap", methods: { stop: ["GET"] } },
    ],
    [
      `${namespacePath}/configmaps/plugin-runtime-${agentDigest}-rev-${revisionDigest}`,
      { kind: "ConfigMap", methods: { stop: ["GET"] } },
    ],
    [
      configMapPath,
      { kind: "ConfigMap", methods: { prepare: ["GET", "PATCH"], stop: ["GET", "DELETE"] } },
    ],
    [
      deploymentPath,
      {
        kind: "Deployment",
        methods: { prepare: ["GET", "POST", "PATCH"], stop: ["GET", "DELETE"] },
      },
    ],
    [
      servicePath,
      { kind: "Service", methods: { prepare: ["GET", "POST", "PATCH"], stop: ["GET", "DELETE"] } },
    ],
    [browserSecretPath, { kind: "Secret", methods: { stop: ["GET", "DELETE"] } }],
    [gatewaySecretPath, { kind: "Secret", methods: { prepare: ["GET"], stop: ["GET", "DELETE"] } }],
    [
      `${secretsPath}/harness-secrets-${agentDigest}-${revisionDigest}`,
      { kind: "Secret", methods: { stop: ["GET"] } },
    ],
  ]);
  const observed = (path: string) => {
    const resource = objects.get(path);
    assert.ok(resource, `Missing fixture resource ${path}`);
    return resource;
  };

  const api = await startKubernetesSdkApi(t, {
    name,
    respond(request): KubernetesSdkResponse | undefined {
      const { method, pathname, searchParams } = request;
      if (method === "GET" && pathname === "/api/v1/namespaces") {
        assert.equal(searchParams.get("labelSelector"), `openclaw.dev/namespace=${tenant.id}`);
        const found = objects.get(namespacePath);
        return { body: kubernetesList("v1", "Namespace", found === undefined ? [] : [found]) };
      }
      if (method === "GET" && pathname === `${namespacePath}/pods`) {
        assert.deepEqual(
          new Set(searchParams.get("labelSelector")?.split(",")),
          new Set([
            ...(phase === "stop" ? [`openclaw.dev/namespace=${tenant.id}`] : []),
            `openclaw.dev/agent=${agentId}`,
            `openclaw.dev/revision=${revisionId}`,
            "openclaw.dev/workload-role=gateway",
          ]),
        );
        return { body: kubernetesList("v1", "Pod", []) };
      }
      if (method === "GET" && phase === "prepare" && pathname === endpointsPath) {
        assert.equal(
          searchParams.get("labelSelector"),
          `kubernetes.io/service-name=${gatewayName}`,
        );
        const { items } = readyServiceEndpointSliceList(gatewayName);
        return {
          body: kubernetesList(
            "discovery.k8s.io/v1",
            "EndpointSlice",
            items.map((slice) => ({
              ...slice,
              apiVersion: "discovery.k8s.io/v1",
              kind: "EndpointSlice",
              addressType: "IPv4",
              metadata: {
                ...slice.metadata,
                name: `${gatewayName}-fixture`,
                namespace,
                ownerReferences: slice.metadata.ownerReferences.map((owner) => ({
                  ...owner,
                  apiVersion: "v1",
                  uid: observed(servicePath).metadata.uid,
                })),
              },
              endpoints: slice.endpoints.map((endpoint) => ({
                ...endpoint,
                addresses: ["10.0.0.1"],
              })),
            })),
          ),
        };
      }
      if (method === "POST" && phase === "prepare" && pathname === secretsPath) {
        const body = asRecord(request.body);
        const metadata = asRecord(body.metadata);
        if (
          body.apiVersion !== "v1" ||
          body.kind !== "Secret" ||
          metadata.namespace !== namespace ||
          metadata.name !== gatewaySecretName
        ) {
          return undefined;
        }
        if (objects.has(gatewaySecretPath)) {
          return {
            status: 409,
            body: {
              apiVersion: "v1",
              kind: "Status",
              status: "Failure",
              reason: "AlreadyExists",
              code: 409,
              message: `secrets "${gatewaySecretName}" already exists`,
              details: { name: gatewaySecretName, kind: "secrets" },
            },
          };
        }
        const stored = wireWrite(body, gatewaySecretPath);
        objects.set(gatewaySecretPath, stored);
        return { status: 201, body: stored };
      }
      if (method !== "GET" && method !== "POST" && method !== "PATCH" && method !== "DELETE") {
        return undefined;
      }
      const resourcePath = method === "POST" ? `${pathname}/${gatewayName}` : pathname;
      const target = resources.get(resourcePath);
      if (!target?.methods[phase]?.includes(method)) {
        return undefined;
      }
      if (method === "GET") {
        const resource = objects.get(pathname);
        if (resource === undefined) {
          return kubernetesNotFound(target.kind, pathname.split("/").at(-1) ?? pathname);
        }
        const previousRequest = api.requests.at(-2);
        if (
          pathname === servicePath &&
          serviceReadinessLabel === "foreign" &&
          previousRequest?.method === "GET" &&
          previousRequest.pathname === deploymentPath
        ) {
          const foreign = withForeignAgent(resource, "labels", "openclaw.dev/agent");
          objects.set(pathname, foreign);
          return { body: foreign };
        }
        if (pathname === deploymentPath && phase === "prepare") {
          const generation = resource.metadata.generation;
          assert.ok(typeof generation === "number");
          return {
            body: {
              ...resource,
              status: singleReplicaReadyDeploymentStatus(generation),
            },
          };
        }
        return { body: resource };
      }
      if (method === "POST" || method === "PATCH") {
        const previous = objects.get(resourcePath);
        const body = asRecord(request.body);
        if (method === "POST") {
          assert.equal(previous, undefined, "a create cannot overwrite an existing Gateway");
        } else if (resourcePath === deploymentPath || resourcePath === servicePath) {
          assert.ok(previous);
          const metadata = asRecord(body.metadata);
          assert.equal(metadata.uid, previous.metadata.uid);
          assert.equal(metadata.resourceVersion, previous.metadata.resourceVersion);
          if (request.headers["content-type"] === "application/merge-patch+json") {
            // A field ownership transfer changes metadata without replacing the workload.
            const updated = wireWrite(
              { ...previous, metadata: { ...previous.metadata, ...metadata } },
              resourcePath,
              previous,
            );
            objects.set(resourcePath, updated);
            return { body: updated };
          }
        }
        const stored = wireWrite(body, resourcePath, previous);
        assert.equal(stored.kind, target.kind);
        const fieldManager = searchParams.get("fieldManager");
        if (fieldManager !== null && fieldManager.length > 0) {
          stored.metadata.managedFields = [
            {
              manager: fieldManager,
              operation: method === "POST" ? "Update" : "Apply",
              apiVersion: stored.apiVersion,
              fieldsType: "FieldsV1",
              fieldsV1: { "f:metadata": {}, "f:spec": {} },
            },
          ];
        }
        if (pathname === namespacePath) {
          stored.status = { phase: "Active" };
        }
        if (resourcePath === deploymentPath) {
          stored.metadata.generation = Number(previous?.metadata.generation ?? 0) + 1;
        }
        objects.set(resourcePath, stored);
        return { status: method === "POST" ? 201 : 200, body: stored };
      }
      // Record any delete the Driver sends. Assertions below inspect the exact
      // UID and resourceVersion transmitted in the SDK's HTTP body.
      objects.delete(pathname);
      return { body: { apiVersion: "v1", kind: "Status", status: "Success", code: 200 } };
    },
  });
  const resourcesForContainer = {
    requests: { cpu: "100m", memory: "64Mi" },
    limits: { cpu: "250m", memory: "128Mi" },
  };
  const options: KubernetesComputeDriverOptions = {
    authentication: api.authentication,
    images: {
      gateway: gatewayImage,
      agent: "openclaw-enterprise/agent-fixture:local",
      requireImmutableDigest: false,
    },
    resources: {
      gateway: resourcesForContainer,
      agent: resourcesForContainer,
      namespace: { quota: { pods: "10" }, containerDefaults: resourcesForContainer },
    },
    network: {
      dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
      gatewayPort: 8080,
      gatewayTrustedProxyCidrs: ["10.42.0.0/16"],
      gatewayClients: [
        { namespace: "openclaw-controller", podLabels: { "app.kubernetes.io/name": "controller" } },
      ],
    },
    servicePrincipalCredentials: { mode: "disabled" },
  };
  const driver = new KubernetesComputeDriver(options);
  const { revision, context } = admittedRevision(driver);
  assert.deepEqual(await driver.ensureNamespace(tenant), {
    namespaceId: tenant.id,
    namespaceReady: true,
  });
  return {
    driver,
    requests: api.requests,
    objects,
    observed,
    async prepare(service: "owned" | "foreign" = "owned") {
      phase = "prepare";
      serviceReadinessLabel = service;
      return driver.prepareRevision(revision, context);
    },
    setAbsentDeployment() {
      assert.ok(objects.delete(deploymentPath));
    },
    retainBrowserCredential() {
      // Retirement must handle a previously provisioned revision credential even
      // when this controller has no browser endpoint. Seed its persisted API shape,
      // not a replacement for the Driver's ownership or deletion decisions.
      objects.set(
        browserSecretPath,
        wireWrite(
          {
            apiVersion: "v1",
            kind: "Secret",
            metadata: {
              name: browserSecretName,
              namespace,
              labels: {
                "app.kubernetes.io/managed-by": "openclaw-enterprise",
                "openclaw.dev/namespace": tenant.id,
                "openclaw.dev/agent": agentId,
                "openclaw.dev/service-principal": servicePrincipalId,
                "openclaw.dev/revision": revisionId,
              },
              annotations: {
                "openclaw.dev/namespace-id": tenant.id,
                "openclaw.dev/agent-id": agentId,
                "openclaw.dev/service-principal-id": servicePrincipalId,
                "openclaw.dev/revision-id": revisionId,
              },
            },
            immutable: true,
            type: "Opaque",
            data: {
              "browser-key": Buffer.from(randomBytes(32).toString("hex")).toString("base64"),
            },
          },
          browserSecretPath,
        ),
      );
    },
    changeAgentAnnotation(path: string) {
      objects.set(path, withForeignAgent(observed(path), "annotations", "openclaw.dev/agent-id"));
    },
    async stop() {
      phase = "stop";
      await driver.stopRevision(revision);
    },
    has(path: string) {
      return objects.has(path);
    },
  };
}

const readyRevision = { namespaceId: tenant.id, agentId, revisionId, ready: true };

registerKubernetesOwnershipRoutingCases();
registerAppliedManifestCases();

test("gateway readiness rejects a foreign Service before accepting endpoint readiness", async (t) => {
  for (const service of ["foreign", "owned"] as const) {
    await t.test(service, async (subtest) => {
      const fixture = await ownershipLifecycleFixture(subtest, `readiness-${service}`);
      assert.deepEqual(await fixture.prepare(), readyRevision);
      const prepareAt = fixture.requests.length;
      if (service === "foreign") {
        await assert.rejects(
          fixture.prepare(service),
          /Refusing unowned Kubernetes Service gateway-/,
        );
      } else {
        assert.deepEqual(await fixture.prepare(service), readyRevision);
      }
      const deployment = fixture.observed(deploymentPath);
      const spec = asRecord(asRecord(asRecord(deployment.spec).template).spec);
      const containers = spec.containers;
      assert.partialDeepStrictEqual(containers, [{ name: "gateway", image: gatewayImage }]);
      assert.equal(
        asRecord(fixture.observed(servicePath).metadata.labels)["openclaw.dev/agent"],
        service === "foreign" ? "foreign-agent" : agentId,
      );

      // Reconciliation already succeeded. Only the Service observation after
      // the ready Deployment read differs between these two runs.
      const preparation = fixture.requests.slice(prepareAt);
      assert.deepEqual(
        preparation
          .slice(service === "owned" ? -3 : -2)
          .map(({ method, pathname }) => [method, pathname]),
        [
          ["GET", deploymentPath],
          ["GET", servicePath],
          ...(service === "owned" ? [["GET", endpointsPath]] : []),
        ],
      );
    });
  }
});

test("a managed Namespace that Kubernetes is deleting is not ready and is not reconciled", async (t) => {
  const fixture = await ownershipLifecycleFixture(t, "deleting-namespace");
  const stored = fixture.objects.get(namespacePath);
  assert.ok(stored);
  // Pinned k3s sets both fields in the first delete update.
  stored.metadata.deletionTimestamp = "2026-12-18T00:00:00.000Z";
  stored.status = { phase: "Terminating" };
  const mark = fixture.requests.length;
  assert.deepEqual(await fixture.driver.ensureNamespace(tenant), {
    namespaceId: tenant.id,
    namespaceReady: false,
  });
  assert.deepEqual(await fixture.prepare(), {
    namespaceId: tenant.id,
    agentId,
    revisionId,
    ready: false,
  });
  assert.deepEqual(
    fixture.requests.slice(mark).filter(({ method }) => method !== "GET"),
    [],
  );
});

test("preparation reuses unchanged applies but repairs drift and recreated resources through the SDK", async (t) => {
  const fixture = await ownershipLifecycleFixture(t, "manifest-rechecks");
  // Repeat ensureNamespace through the real SDK to verify reserved-word models
  // (LimitRange._default and NetworkPolicy ingress._from) also reuse receipts.
  const ensureAgain = fixture.requests.length;
  assert.equal((await fixture.driver.ensureNamespace(tenant)).namespaceReady, true);
  assert.deepEqual(
    fixture.requests
      .slice(ensureAgain)
      .filter(({ method }) => method !== "GET")
      .map(({ method, pathname }) => `${method} ${pathname}`),
    [],
    "unchanged Namespace, ResourceQuota, LimitRange, and ingress NetworkPolicies must skip PATCH",
  );

  assert.deepEqual(await fixture.prepare(), readyRevision);
  const creates = fixture.requests.filter(({ method }) => method === "POST");
  for (const path of [deploymentPath, servicePath]) {
    assert.ok(creates.some(({ pathname }) => `${pathname}/${gatewayName}` === path));
  }

  // Confirm Apply ownership before testing whether a status change reuses the receipts.
  assert.deepEqual(await fixture.prepare(), readyRevision);
  for (const path of [deploymentPath, servicePath]) {
    assert.partialDeepStrictEqual(fixture.observed(path).metadata.managedFields, [
      { manager: "openclaw-enterprise-compute", operation: "Apply" },
    ]);
  }

  // Status progression on the Deployment advances resourceVersion without changing generation.
  const deployment = fixture.observed(deploymentPath);
  fixture.objects.set(deploymentPath, {
    ...deployment,
    metadata: { ...deployment.metadata, resourceVersion: "50" },
  });

  const unchanged = fixture.requests.length;
  assert.deepEqual(await fixture.prepare(), readyRevision);
  const recheck = fixture.requests.slice(unchanged);
  assert.equal(recheck.filter(({ method }) => method !== "GET").length, 0);
  assert.ok(
    recheck.some(({ pathname }) => pathname === gatewaySecretPath),
    "runtime credentials are still verified",
  );
  assert.ok(
    recheck.some(({ pathname }) => pathname === endpointsPath),
    "readiness is still observed",
  );

  // Clearing managedFields on the Deployment invalidates the generation shortcut and re-applies.
  const deploymentWithoutOwnership = fixture.observed(deploymentPath);
  fixture.objects.set(deploymentPath, {
    ...deploymentWithoutOwnership,
    metadata: {
      ...deploymentWithoutOwnership.metadata,
      resourceVersion: "51",
      managedFields: [],
    },
  });
  const ownershipCleared = fixture.requests.length;
  assert.deepEqual(await fixture.prepare(), readyRevision);
  assert.deepEqual(
    fixture.requests
      .slice(ownershipCleared)
      .filter(({ method }) => method === "PATCH")
      .map(({ pathname }) => pathname),
    [deploymentPath],
    "clearing Deployment managedFields must reassert SSA ownership",
  );

  // A fresh GET must expose and repair changes even after a successful earlier apply.
  const service = fixture.observed(servicePath);
  const selector = asRecord(asRecord(service.spec).selector);
  fixture.objects.set(servicePath, {
    ...service,
    metadata: { ...service.metadata, resourceVersion: "100" },
    spec: { ...asRecord(service.spec), selector: { "app.kubernetes.io/name": "drifted" } },
  });
  const drifted = fixture.requests.length;
  assert.deepEqual(await fixture.prepare(), readyRevision);
  assert.deepEqual(asRecord(fixture.observed(servicePath).spec).selector, selector);
  assert.deepEqual(
    fixture.requests
      .slice(drifted)
      .filter(({ method }) => method === "PATCH")
      .map(({ pathname }) => pathname),
    [servicePath],
  );

  // UID changes invalidate even when the wire fixture reuses a resourceVersion.
  const replaced = fixture.observed(servicePath);
  fixture.objects.set(servicePath, {
    ...replaced,
    metadata: { ...replaced.metadata, uid: randomUUID() },
  });
  const recreated = fixture.requests.length;
  assert.deepEqual(await fixture.prepare(), readyRevision);
  assert.ok(
    fixture.requests
      .slice(recreated)
      .some(({ method, pathname }) => method === "PATCH" && pathname === servicePath),
  );

  fixture.objects.delete(servicePath);
  assert.deepEqual(await fixture.prepare(), readyRevision);
  assert.ok(fixture.objects.has(servicePath), "a missing resource is recreated");

  fixture.changeAgentAnnotation(servicePath);
  const foreign = fixture.requests.length;
  await assert.rejects(fixture.prepare(), /Refusing unowned Kubernetes Service/);
  assert.equal(fixture.requests.slice(foreign).filter(({ method }) => method !== "GET").length, 0);
});

test("runtime resource deletion rejects foreign resources and retains exact UID preconditions", async (t) => {
  const candidates = [
    { name: "foreign-service", foreign: servicePath, deploymentMissing: true },
    { name: "foreign-config-map", foreign: configMapPath, deploymentMissing: true },
    { name: "foreign-browser-secret", foreign: browserSecretPath, deploymentMissing: true },
    { name: "foreign-secret", foreign: gatewaySecretPath, deploymentMissing: true },
    {
      name: "owned-without-browser-secret",
      foreign: undefined,
      deploymentMissing: true,
      browserSecretPresent: false,
    },
    { name: "owned", foreign: undefined, deploymentMissing: true },
    { name: "owned-deployment", foreign: undefined, deploymentMissing: false },
  ];
  for (const { name, foreign, deploymentMissing, browserSecretPresent = true } of candidates) {
    await t.test(name, async (subtest) => {
      const fixture = await ownershipLifecycleFixture(subtest, name);
      assert.deepEqual(await fixture.prepare(), readyRevision);
      if (browserSecretPresent) {
        fixture.retainBrowserCredential();
      }
      const orderedDeletes = [
        ...(deploymentMissing ? [] : [deploymentPath]),
        servicePath,
        configMapPath,
        ...(browserSecretPresent ? [browserSecretPath] : []),
        gatewaySecretPath,
      ];
      const expectedDeletes = orderedDeletes
        .slice(0, foreign === undefined ? undefined : orderedDeletes.indexOf(foreign))
        .map((pathname) => {
          const { uid, resourceVersion } = fixture.observed(pathname).metadata;
          // Both shared names can survive a cutover with the same UID.
          const shared = pathname === deploymentPath || pathname === servicePath;
          return {
            pathname,
            body: {
              preconditions: { uid, ...(shared ? { resourceVersion } : {}) },
            },
          };
        });
      if (deploymentMissing) {
        // Stop may be retried after the Gateway Deployment has already disappeared.
        fixture.setAbsentDeployment();
      }
      const stopAt = fixture.requests.length;
      if (foreign === undefined) {
        await fixture.stop();
      } else {
        fixture.changeAgentAnnotation(foreign);
        const resource = fixture.observed(foreign);
        await assert.rejects(fixture.stop(), {
          message: `Refusing unowned Kubernetes ${resource.kind} ${resource.metadata.name}.`,
        });
        assert.ok(fixture.has(foreign));
        assert.ok(
          fixture.requests
            .slice(stopAt)
            .some(({ method, pathname }) => method === "GET" && pathname === foreign),
        );
      }
      assert.deepEqual(
        fixture.requests
          .slice(stopAt)
          .filter(({ method }) => method !== "GET")
          .map(({ method, pathname, body }) => ({ method, pathname, body })),
        expectedDeletes.map(({ pathname, body }) => ({ method: "DELETE", pathname, body })),
      );
      for (const { pathname } of expectedDeletes) {
        assert.equal(fixture.has(pathname), false);
      }
    });
  }
});

registerSealedNamespacePolicyCase();
