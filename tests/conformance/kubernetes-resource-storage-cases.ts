import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import {
  createKubernetesComputeDriver,
  harnessWorkspacePreparationScript,
  KubernetesComputeDriver,
  kubernetesNamespaceName,
  type KubernetesComputeDriverOptions,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import {
  admitLoggingConfiguration,
  requireConfiguration,
  ConfigurationValidationError,
} from "../../packages/contracts/src/index.ts";
import {
  podTemplate,
  resourceRecord,
  resourceRecords,
} from "../helpers/kubernetes-rendered-resources.ts";
import {
  digest,
  options,
  preparedAuth,
  routedRevision,
  tenant,
} from "../helpers/kubernetes-routed-scenarios.mjs";
import { workspaceSetupFixture } from "../helpers/kubernetes-workspace-setup.ts";
import { harnessTlsFixture } from "../helpers/harness-tls.ts";
import { twoClusterOptions } from "./kubernetes-gateway-routing-cases.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { recordingNativeSandbox } from "./kubernetes-dedicated-deploy-fixture.ts";
import { managedSandbox, stagedManagedRelease } from "./kubernetes-managed-release-cases.ts";

export function checkRequiredResourceFields() {
  const configured = options().resources;

  for (const [resources, path] of [
    [
      { ...configured, gateway: { limits: { cpu: "250m", memory: "128Mi" } } },
      "/resources/gateway/requests",
    ],
    [
      {
        ...configured,
        agent: { requests: { cpu: "100m", memory: "64Mi" }, limits: { cpu: "250m" } },
      },
      "/resources/agent/limits/memory",
    ],
    [
      {
        ...configured,
        namespace: {
          ...configured.namespace,
          containerDefaults: {
            requests: { cpu: "100m" },
            limits: { cpu: "250m", memory: "128Mi" },
          },
        },
      },
      "/resources/namespace/containerDefaults/requests/memory",
    ],
  ] satisfies [KubernetesComputeDriverOptions["resources"], string][]) {
    assert.throws(
      () => createKubernetesComputeDriver(options({ resources })),
      (error) => {
        assert.ok(error instanceof ConfigurationValidationError);
        assert.deepEqual(
          error.error.details.map(({ path, code }) => ({ path, code })),
          [{ path, code: "REQUIRED" }],
        );
        return true;
      },
    );
  }
}

function separateResources() {
  const configured = options();
  const { gateway, agent, namespace } = configured.resources;
  const quota: Record<string, string> = structuredClone(namespace.quota);
  return {
    ...configured,
    resources: {
      gateway: structuredClone(gateway),
      agent: structuredClone(agent),
      namespace: { quota, containerDefaults: structuredClone(namespace.containerDefaults) },
    },
  };
}

export function checkSignedResourceQuantities() {
  // A negative request can be below a valid limit; ordering alone does not make it valid.
  // Exercise each workload role, both quantity fields, and signed zero separately.
  for (const role of ["gateway", "agent", "defaults"] as const) {
    for (const field of ["cpu", "memory"] as const) {
      for (const kind of ["requests", "limits"] as const) {
        const configured = separateResources();
        const resources =
          role === "defaults"
            ? configured.resources.namespace.containerDefaults
            : configured.resources[role];
        resources[kind][field] = "-1";
        if (kind === "limits") {
          resources.requests[field] = "0";
        }
        assert.throws(
          () => requireConfiguration(KubernetesComputeDriver, configured),
          (error) => {
            assert.ok(error instanceof ConfigurationValidationError);
            const prefix = role === "defaults" ? "namespace/containerDefaults" : role;
            assert.ok(
              error.error.details.some(
                (detail) =>
                  detail.path === `/resources/${prefix}/${kind}/${field}` &&
                  /non-negative Kubernetes quantity/.test(detail.message ?? ""),
              ),
            );
            return true;
          },
        );
      }
      const zero = separateResources();
      const resources =
        role === "defaults" ? zero.resources.namespace.containerDefaults : zero.resources[role];
      resources.requests[field] = "-0";
      resources.limits[field] = "0";
      assert.doesNotThrow(() => requireConfiguration(KubernetesComputeDriver, zero));
    }
  }
}

export function checkResourceQuantityDiagnostics() {
  for (const [role, kind, field, value] of [
    ["gateway", "limits", "cpu", 4],
    ["agent", "limits", "cpu", 1],
    ["agent", "requests", "cpu", 0.5],
  ] as const) {
    const configured = separateResources();
    Object.assign(configured.resources[role][kind], { [field]: value });
    assert.throws(
      () => requireConfiguration(KubernetesComputeDriver, configured),
      (error) => {
        assert.ok(error instanceof ConfigurationValidationError);
        assert.ok(
          error.error.details.some(({ path }) => path === `/resources/${role}/${kind}/${field}`),
        );
        return true;
      },
    );
  }
  const defaults = separateResources();
  Object.assign(defaults.resources.namespace.containerDefaults.limits, { cpu: 4 });
  assert.throws(
    () => requireConfiguration(KubernetesComputeDriver, defaults),
    ConfigurationValidationError,
  );
  const quota = separateResources();
  Object.assign(quota.resources.namespace.quota, { pods: 10 });
  assert.throws(
    () => requireConfiguration(KubernetesComputeDriver, quota),
    ConfigurationValidationError,
  );
  // The API server refuses the Namespace's ResourceQuota at the first deployment otherwise
  // (finding 2357): resource names are qualified names, and a name without a prefix is a
  // standard quota resource; values are non-negative quantities.
  for (const [resource, value, message] of [
    ["bad key", "1", /Namespace quota resource "bad key" must be a Kubernetes resource name/],
    ["https://kubernetes.io/pods", "1", /must be a Kubernetes resource name/],
    ["count/", "1", /must be a Kubernetes resource name/],
    ["Example.com/gpu", "1", /must be a Kubernetes resource name/],
    ["podz", "1", /Namespace quota resource "podz" must be a Kubernetes resource name/],
    // A standard name must match whole: the API server refuses a longer one.
    ["podsx", "1", /Namespace quota resource "podsx" must be a Kubernetes resource name/],
    [
      "pods",
      "ten",
      /Namespace quota resource pods must be a non-negative Kubernetes quantity string/,
    ],
    ["limits.memory", "8 Gi", /must be a non-negative Kubernetes quantity string/],
    // Kubernetes rounds a nonzero sub-Nano quantity away from zero.
    ["requests.cpu", "-0.00000000001", /must be a non-negative Kubernetes quantity string/],
  ] as const) {
    const configured = separateResources();
    configured.resources.namespace.quota[resource] = value;
    assert.throws(
      () => requireConfiguration(KubernetesComputeDriver, configured),
      (error) => {
        assert.ok(error instanceof ConfigurationValidationError);
        assert.match(error.error.details.map((detail) => detail.message).join("\n"), message);
        return true;
      },
    );
  }
  const extended = separateResources();
  Object.assign(extended.resources.namespace.quota, {
    "count/deployments.apps": "4",
    "requests.nvidia.com/gpu": "2",
    "limits.memory": "8Gi",
    "requests.storage": "100Gi",
    "services.loadbalancers": "0",
    "requests.hugepages-2Mi": "1Gi",
  });
  requireConfiguration(KubernetesComputeDriver, extended);
  // Every standard quota resource without a prefix (ValidateResourceQuotaResourceName) loads.
  for (const resource of [
    "cpu",
    "memory",
    "ephemeral-storage",
    "limits.cpu",
    "requests.ephemeral-storage",
    "limits.ephemeral-storage",
    "hugepages-1Gi",
    "services",
    "services.nodeports",
    "replicationcontrollers",
    "resourcequotas",
    "secrets",
    "configmaps",
    "persistentvolumeclaims",
  ]) {
    const standard = separateResources();
    standard.resources.namespace.quota[resource] = "1";
    requireConfiguration(KubernetesComputeDriver, standard);
  }
  // A missing value is still reported as missing, and quoted cores pass.
  const missing = separateResources();
  const { memory } = missing.resources.gateway.limits;
  const resources = {
    ...missing.resources,
    gateway: { ...missing.resources.gateway, limits: { memory } },
  };
  assert.throws(
    () => requireConfiguration(KubernetesComputeDriver, { ...missing, resources }),
    ConfigurationValidationError,
  );
  const quoted = separateResources();
  quoted.resources.gateway.limits.cpu = "4";
  requireConfiguration(KubernetesComputeDriver, quoted);
}

export function checkCountedQuotaPrecision() {
  for (const resource of [
    "pods",
    "services",
    "services.nodeports",
    "services.loadbalancers",
    "replicationcontrollers",
    "resourcequotas",
    "secrets",
    "configmaps",
    "persistentvolumeclaims",
    "count/deployments.apps",
    "example.com/gpu",
    "kubernetes.io.example/gpu",
  ]) {
    const configured = separateResources();
    configured.resources.namespace.quota = { [resource]: "1500m" };
    assert.throws(
      () => requireConfiguration(KubernetesComputeDriver, configured),
      (error) => {
        assert.ok(error instanceof ConfigurationValidationError);
        assert.deepEqual(error.error.details, [
          {
            path: "/resources/namespace/quota",
            code: "INVALID_FORMAT",
            message: `Namespace quota resource ${resource} must satisfy Kubernetes integer precision; use a whole count such as 4.`,
          },
        ]);
        return true;
      },
    );
  }
  // Upstream ValidateResourceQuotaSpec controls: suffixes can represent whole counts;
  // its MilliValue check also retains values that round up to a whole milliscaled count.
  for (const [resource, quantity] of [
    ["pods", "0"],
    ["pods", "-0"],
    ["pods", "1000m"],
    ["pods", "1.5Ki"],
    ["pods", "1e3"],
    ["pods", "0.9999"],
    ["pods", "1.9999"],
    ["requests.cpu", "500m"],
    ["requests.memory", "1.5Gi"],
    ["requests.nvidia.com/gpu", "1500m"],
    ["example.kubernetes.io/gpu", "1500m"],
    // Native classification uses the namespace suffix, not a DNS-label boundary.
    ["notkubernetes.io/gpu", "1500m"],
  ] as const) {
    const configured = separateResources();
    configured.resources.namespace.quota = { [resource]: quantity };
    const validated = requireConfiguration(KubernetesComputeDriver, configured);
    assert.equal(validated.resources.namespace.quota[resource], quantity);
  }
}

export function checkResourceRequestLimits() {
  const pairs = [
    ["cpu", "500m", "250m", false],
    ["cpu", "0.5", "250m", false],
    ["cpu", "250m", "0.5", true],
    ["cpu", "2e-3", "1m", false],
    ["cpu", "1.00000000001", "1.000000001", true],
    ["memory", "2Gi", "1.5Gi", false],
    ["memory", "1.5Gi", "2Gi", true],
    ["memory", "1.5Ki", "1536", true],
    ["memory", "0.00000000001", "1n", true],
    ["memory", "9223372036854775808", "9223372036854775807", false],
    ["memory", "8Ei", "9223372036854775807", true],
    ["memory", "9E", "8Ei", true],
    ["memory", "\u00851Gi\u0085", "1024Mi", true],
  ] as const;
  for (const role of ["gateway", "agent", "namespace.containerDefaults"] as const) {
    for (const [resource, request, limit, accepted] of pairs) {
      const configured = separateResources();
      const selected =
        role === "namespace.containerDefaults"
          ? configured.resources.namespace.containerDefaults
          : configured.resources[role];
      selected.requests[resource] = request;
      selected.limits[resource] = limit;
      if (accepted) {
        assert.doesNotThrow(() => createKubernetesComputeDriver(configured));
      } else {
        assert.throws(
          () => createKubernetesComputeDriver(configured),
          ConfigurationValidationError,
        );
      }
    }
  }
}

function optionsWithRuntime(
  overrides: Partial<
    Pick<
      NonNullable<KubernetesComputeDriverOptions["runtime"]>,
      "transportSecretPrefix" | "gatewayStorageClassName" | "gatewayStorageSizeGiB"
    >
  >,
) {
  return options({
    runtime: {
      transportSecretPrefix: "transport",
      gatewayStorageClassName: "local-path",
      ...overrides,
    },
  });
}

export function checkTransportSecretPrefix() {
  for (const transportSecretPrefix of ["Bad_Prefix", "bad prefix", `${"a".repeat(242)}`]) {
    assert.throws(
      () =>
        requireConfiguration(
          KubernetesComputeDriver,
          optionsWithRuntime({ transportSecretPrefix }),
        ),
      ConfigurationValidationError,
    );
  }
  requireConfiguration(
    KubernetesComputeDriver,
    optionsWithRuntime({ transportSecretPrefix: "transport" }),
  );
}

export function checkRequiredGatewayStorageClass() {
  for (const gatewayStorageClassName of [undefined, "", " "]) {
    const configured =
      gatewayStorageClassName === undefined
        ? optionsWithRuntime({})
        : optionsWithRuntime({ gatewayStorageClassName });
    if (gatewayStorageClassName === undefined) {
      assert.ok(
        Reflect.set(configured, "runtime", { ...configured.runtime, gatewayStorageClassName }),
      );
    }
    assert.throws(() => createKubernetesComputeDriver(configured), ConfigurationValidationError);
  }
}

export function checkGatewayStorageClassNames() {
  for (const gatewayStorageClassName of [
    "Bad_Class",
    "bad class",
    "-local-path",
    "a".repeat(254),
  ]) {
    assert.throws(
      () => createKubernetesComputeDriver(optionsWithRuntime({ gatewayStorageClassName })),
      ConfigurationValidationError,
    );
  }
  for (const gatewayStorageClassName of ["a".repeat(253), "gp3.encrypted"]) {
    assert.doesNotThrow(() =>
      createKubernetesComputeDriver(optionsWithRuntime({ gatewayStorageClassName })),
    );
  }
}

export function checkGatewayStorageCapacity() {
  for (const gatewayStorageSizeGiB of [
    0,
    -1,
    1.5,
    65537,
    Number.MAX_SAFE_INTEGER + 1,
    NaN,
    Infinity,
    "100",
    null,
  ]) {
    const configured =
      typeof gatewayStorageSizeGiB === "number"
        ? optionsWithRuntime({ gatewayStorageSizeGiB })
        : optionsWithRuntime({});
    if (typeof gatewayStorageSizeGiB !== "number") {
      assert.ok(
        Reflect.set(configured, "runtime", { ...configured.runtime, gatewayStorageSizeGiB }),
      );
    }
    assert.throws(
      () => requireConfiguration(KubernetesComputeDriver, configured),
      ConfigurationValidationError,
    );
    assert.throws(() => createKubernetesComputeDriver(configured), ConfigurationValidationError);
  }
  for (const gatewayStorageSizeGiB of [1, 65536]) {
    const configured = optionsWithRuntime({ gatewayStorageSizeGiB });
    requireConfiguration(KubernetesComputeDriver, configured);
    assert.doesNotThrow(() => createKubernetesComputeDriver(configured));
  }
}

export function checkGatewayStoragePlacement() {
  const driver = createKubernetesComputeDriver(
    options({
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        nodeSelector: { "oce-role": "agents", "topology.kubernetes.io/zone": "us-east-2a" },
      },
    }),
  );
  const namespace = kubernetesNamespaceName(tenant.id);
  const ownership = { namespaceId: tenant.id, agentId: "agent-node-selector" };
  const gateway = driver["deployment"]({
    name: "gateway",
    ownership,
    namespace: { name: namespace, plane: "execution" },
    images: "gateway:local",
    serviceAccountName: "gateway",
    role: "gateway",
    environment: {},
    loggingLevel: "info",
    configuration: driver["gatewayConfiguration"](
      routedRevision(driver, {
        agentId: ownership.agentId,
      }),
      undefined,
      { name: namespace, plane: "execution" },
    ),
    harnessAuth: preparedAuth(driver, namespace, false),
  });
  const template = gateway.spec?.template;
  assert.ok(template && typeof template === "object" && "spec" in template);
  const pod = template.spec;
  assert.ok(pod && typeof pod === "object" && "nodeSelector" in pod && "initContainers" in pod);
  assert.ok(Array.isArray(pod.initContainers));

  assert.deepEqual(pod.nodeSelector, {
    "oce-role": "control-plane",
  });
  assert.equal(pod.initContainers[0].name, "prepare-private-state");
}

function storagePod(workload: Parameters<typeof podTemplate>[0]) {
  const pod = resourceRecord(podTemplate(workload).spec, "pod spec");
  const [container] = resourceRecords(pod.containers, "containers");
  const [init] = resourceRecords(pod.initContainers, "initContainers");
  assert.ok(container && init);
  const args = init.args;
  assert.ok(Array.isArray(args) && typeof args[0] === "string");
  const initialization: string = args[0];
  return {
    pod,
    init,
    initialization,
    security: resourceRecord(pod.securityContext, "securityContext"),
    volumes: resourceRecords(pod.volumes, "volumes"),
    mounts: resourceRecords(container.volumeMounts, "volumeMounts"),
    cacheEnv: resourceRecords(container.env, "env").filter(
      ({ name }) => name === "NODE_DISABLE_COMPILE_CACHE",
    ),
  };
}

function writableDirectories(name: string, paths: readonly (readonly [string, string])[]) {
  return paths.map(([mountPath, subPath]) => ({ name, mountPath, subPath, readOnly: false }));
}

function checkPrivateStatePreparation(
  { mounts, init, security, initialization }: ReturnType<typeof storagePod>,
  privateMount: { name: string; mountPath: string },
) {
  assert.deepEqual(init.volumeMounts, [
    { name: "runtime-state", mountPath: "/runtime-state" },
    { name: "runtime-temporary", mountPath: "/runtime-temporary" },
    privateMount,
  ]);
  for (const [name, mountPath, subPath] of [
    ["runtime-state", "/home/node", "home"],
    ["runtime-temporary", "/tmp", "tmp"],
  ] as const) {
    assert.deepEqual(
      mounts.filter((mount) => mount.mountPath === mountPath),
      [{ name, mountPath, subPath }],
    );
    assert.ok(initialization.includes(`/${name}/${subPath}`));
  }
  if (privateMount.mountPath === "/gateway-state") {
    assert.ok(initialization.includes("/gateway-state/skill-library"));
    assert.ok(initialization.includes("/gateway-state/delivery-queue-media"));
  }
  // Avoid recursively changing ownership of retained data on every start.
  assert.equal(security.fsGroup, 1000);
  assert.equal(security.fsGroupChangePolicy, "OnRootMismatch");
}

export function checkGatewayAndHarnessStorage() {
  const driver = createKubernetesComputeDriver(optionsWithRuntime({}));
  const agentId = "agent-private-storage";
  const ownership = { namespaceId: tenant.id, agentId };
  const name = kubernetesNamespaceName(tenant.id);
  const namespace = { name, plane: "execution" } as const;
  const claim = driver["gatewayPrivateStateClaim"](agentId, ownership, namespace);
  const workspaceClaim = driver["harnessWorkspaceClaim"](agentId, ownership, namespace).metadata
    .name;
  assert.deepEqual(claim.spec, {
    accessModes: ["ReadWriteOnce"],
    volumeMode: "Filesystem",
    storageClassName: "local-path",
    resources: { requests: { storage: "10Gi" } },
  });
  const { annotations } = claim.metadata;
  assert.ok(annotations && claim.metadata.name && workspaceClaim);
  assert.equal(annotations["openclaw.dev/agent-id"], agentId);
  assert.equal(annotations["openclaw.dev/namespace-id"], tenant.id);
  assert.equal(annotations["openclaw.dev/revision-id"], undefined);
  assert.notEqual(claim.metadata.name, workspaceClaim);
  assert.notEqual(
    claim.metadata.name,
    driver["gatewayPrivateStateClaim"](
      "another-agent",
      { ...ownership, agentId: "another-agent" },
      namespace,
    ).metadata.name,
  );

  const gatewayState = "openclaw-gateway-state";
  const config = driver["gatewayConfiguration"](
    routedRevision(driver, { agentId }),
    undefined,
    namespace,
  );
  const workspaceSetup = driver["options"].images.gateway;
  const gatewayDeployment = (embedded: boolean, configuration = config) =>
    driver["deployment"]({
      name: "gateway",
      ownership,
      namespace,
      images: { runtime: "gateway:local", workspaceSetup },
      serviceAccountName: "gateway",
      role: "gateway",
      environment: {},
      loggingLevel: "info",
      configuration,
      embedded,
      harnessAuth: preparedAuth(driver, name, embedded),
    });
  for (const embedded of [false, true]) {
    const gateway = gatewayDeployment(embedded);
    const rendered = storagePod(gateway);
    const { pod, mounts, cacheEnv, volumes, security, init } = rendered;
    assert.equal(pod.terminationGracePeriodSeconds, 330);
    assert.deepEqual(
      cacheEnv,
      embedded ? [] : [{ name: "NODE_DISABLE_COMPILE_CACHE", value: "1" }],
    );
    assert.deepEqual(pod.nodeSelector, embedded ? undefined : { "oce-role": "control-plane" });
    const privateVolumes = volumes.filter(({ name }) => name === gatewayState);
    assert.equal(privateVolumes.length, 1);
    assert.deepEqual(privateVolumes[0]?.persistentVolumeClaim, { claimName: claim.metadata.name });
    assert.ok(!volumes.some(({ name }) => name === "openclaw-workspace"));

    // Retain whole directories so SQLite WAL and SHM siblings survive replacement.
    const home = "/home/node/.openclaw";
    assert.deepEqual(
      mounts.filter(({ name }) => name === gatewayState),
      writableDirectories(gatewayState, [
        [`${home}/state`, "state"],
        [`${home}/client`, "client"],
        [`${home}/agents/main/agent`, "agent"],
        [`${home}/media`, "media"],
        [`${home}/delivery-queue-media`, "delivery-queue-media"],
        [`${home}/worktrees`, "worktrees"],
        [`${home}/worktree-sources`, "worktree-sources"],
        [`${home}/skill-library`, "skill-library"],
        embedded
          ? [`${home}/workspace`, "workspace"]
          : [`${home}/agents/main/sessions`, "sessions"],
      ]),
    );
    if (embedded) {
      const replacement = storagePod(
        gatewayDeployment(true, {
          name: "configuration-2",
          annotations: {},
          loggingLevel: "info",
          usesGatewayPasswordEnv: false,
          usesWritableNativeAdminConfig: false,
          workspace: undefined,
          revision: 2,
          revisionId: "revision-2",
          gatewayManagedMode: false,
        }),
      );
      assert.deepEqual(
        replacement.volumes.filter(({ name }) => name === gatewayState),
        privateVolumes,
      );
      assert.deepEqual(
        replacement.mounts.filter(({ subPath }) => subPath === "workspace"),
        mounts.filter(({ subPath }) => subPath === "workspace"),
      );
    }

    // Codex home overlays the persistent Agent directory. Its backing store must die with the Pod.
    const codexHome = `${home}/agents/main/agent/codex-home`;
    assert.deepEqual(
      mounts.filter(({ mountPath }) => mountPath === codexHome),
      [{ name: "runtime-state", mountPath: codexHome, subPath: "home/gateway-codex-home" }],
    );
    assert.deepEqual(
      volumes.filter(({ name }) => name === "runtime-state"),
      [{ name: "runtime-state", emptyDir: { sizeLimit: "1Gi" } }],
      "Gateway Codex home must be backed by a bounded emptyDir",
    );
    checkPrivateStatePreparation(rendered, { name: gatewayState, mountPath: "/gateway-state" });
    assert.equal(init.env, undefined);
    assert.equal(security.runAsUser, 1000);
    assert.equal(resourceRecord(gateway.spec?.strategy, "strategy").type, "Recreate");
  }

  const harness = driver["deployment"]({
    name: "agent",
    ownership: { ...ownership, revisionId: "revision-render" },
    namespace,
    images: { runtime: "agent:local", workspaceSetup },
    serviceAccountName: "agent",
    role: "agent",
    environment: {},
    loggingLevel: "info",
    harnessAuth: preparedAuth(driver, name, false),
  });
  const rendered = storagePod(harness);
  assert.deepEqual(rendered.cacheEnv, []);
  assert.ok(!JSON.stringify(harness).includes(claim.metadata.name));
  assert.ok(!JSON.stringify(harness).includes(gatewayState));
  const workspace = "openclaw-workspace";
  // The Harness keeps task files and Codex rollouts but never mounts Gateway transcripts.
  assert.deepEqual(
    rendered.mounts.filter(({ name }) => name === workspace),
    writableDirectories(workspace, [
      ["/home/node/workspace", "workspace"],
      ["/home/node/.codex/generated_images", "generated-images"],
      ["/home/node/.codex/sessions", "codex-sessions"],
    ]),
  );
  checkPrivateStatePreparation(rendered, {
    name: workspace,
    mountPath: "/harness-workspace-state",
  });
  assert.ok(
    rendered.initialization.includes(
      harnessWorkspacePreparationScript(
        ["workspace", "generated-images", "codex-sessions"].map(
          (dir) => `/harness-workspace-state/${dir}`,
        ),
      ),
    ),
  );

  // Node credentials survive Pod and revision changes, isolated by Harness on the same claim.
  const revision = routedRevision(driver, {
    agentId,
    id: "revision-node-state",
    configuration: {},
    harness: { id: "openclaw", mode: "dedicated" },
  });
  const withNode = (candidate: typeof revision) => {
    const workload = structuredClone(harness);
    const nodeName = driver["workspaceNodeName"](candidate);
    driver["addWorkspaceNode"](workload, nodeName, undefined, candidate, false);
    const { security, initialization, volumes, mounts } = storagePod(workload);
    assert.deepEqual(security, rendered.security);
    assert.match(initialization, /chmodSync\(path, 0o700\)/);
    assert.ok(initialization.includes(`/harness-workspace-state/${nodeName}`));
    const sandboxMounts = mounts.filter(({ name }) => name === workspace);
    const persistentVolume = volumes.find(({ name }) => name === workspace);
    assert.deepEqual(persistentVolume?.persistentVolumeClaim, { claimName: workspaceClaim });
    const node = sandboxMounts.at(-1);
    assert.ok(node && node.mountPath === "/home/node/.openclaw-node");
    assert.equal(node.readOnly, false);
    assert.ok(typeof node.subPath === "string" && !node.subPath.includes("/"));
    return { mounts: sandboxMounts, node };
  };
  const original = withNode(revision);
  assert.deepEqual(withNode(revision), original);
  assert.deepEqual(withNode({ ...revision, id: "replacement-node-state" }), original);
  const other = withNode({ ...revision, harness: { ...revision.harness, id: "codex" } });
  assert.notEqual(other.node.subPath, original.node.subPath);
  assert.deepEqual(other.mounts.slice(0, -1), original.mounts.slice(0, -1));
}

type FixtureObjects = ReturnType<typeof workspaceSetupFixture>["objects"];

function gatewayDocumentObject(objects: FixtureObjects, agentId: string, revisionId: string) {
  const key = [...objects.keys()].find((entry) =>
    entry.endsWith(`:gateway-${digest(agentId)}-rev-${digest(revisionId)}`),
  );
  assert.ok(key !== undefined, "expected rendered Gateway ConfigMap");
  const configMap = objects.get(key);
  assert.ok(configMap !== undefined);
  const data = resourceRecord(configMap.data, "Gateway ConfigMap data");
  const raw = data["openclaw.json"];
  assert.ok(typeof raw === "string");
  return {
    key,
    configMap,
    raw,
    rendered: JSON.parse(raw) as Record<string, unknown>,
  };
}

function gatewayStateClaimStorage(objects: FixtureObjects, agentId: string): unknown {
  const key = [...objects.keys()].find(
    (entry) =>
      entry.startsWith("PersistentVolumeClaim:") &&
      entry.endsWith(`:gateway-state-${digest(agentId)}`),
  );
  assert.ok(key !== undefined, "expected Gateway private-state PVC");
  const claim = objects.get(key);
  assert.ok(claim !== undefined);
  const spec = resourceRecord(claim.spec, "Gateway PVC spec");
  const resources = resourceRecord(spec.resources, "Gateway PVC resources");
  const requests = resourceRecord(resources.requests, "Gateway PVC requests");
  return requests.storage;
}

export async function checkGatewaySessionDiskBudgetDerivation() {
  for (const [gatewayStorageSizeGiB, expectedBudget, expectedClaim] of [
    [undefined, "5120mb", "10Gi"],
    [1, "512mb", "1Gi"],
    [20, "10240mb", "20Gi"],
    [65536, "10240mb", "65536Gi"],
  ] as const) {
    for (const topology of ["embedded", "dedicated-codex", "dedicated-openclaw"] as const) {
      const runtimeOptions = {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
        ...(gatewayStorageSizeGiB === undefined ? {} : { gatewayStorageSizeGiB }),
      };
      const provisions: Parameters<typeof recordingNativeSandbox>[0] extends (infer T)[]
        ? T[]
        : never = [];
      const sandboxDriver =
        topology === "dedicated-openclaw"
          ? { ...managedSandbox(() => {}), ...recordingNativeSandbox(provisions) }
          : undefined;
      const staged = sandboxDriver === undefined ? undefined : stagedManagedRelease(sandboxDriver);
      const { driver, revision, objects, state, context } = workspaceSetupFixture(
        topology === "embedded",
        true,
        undefined,
        { runtime: runtimeOptions },
        sandboxDriver === undefined
          ? {}
          : {
              sandboxDriver,
              credentialDeliveryRegistration: staged!.credentialDeliveryRegistration,
            },
      );
      let preparedRevision = revision;
      if (topology === "dedicated-openclaw") {
        const nativeConfiguration = createHarnessConfiguration("openclaw", "team/model");
        const openai = nativeConfiguration.models.providers.openai;
        assert.ok(openai !== undefined);
        openai.baseUrl = "https://api.openai.com/v1";
        openai.api = "openai-responses";
        assert.ok(revision.configuration.gateway !== undefined);
        preparedRevision = routedRevision(driver, {
          id: revision.id,
          agentId: revision.agentId,
          harness: { id: "openclaw", version: "1.0.0", mode: "dedicated" },
          sandboxDriverId: sandboxDriver!.id,
          ...staged!.revision,
          configuration: admitLoggingConfiguration(
            {
              ...nativeConfiguration,
              gateway: revision.configuration.gateway,
            },
            "info",
          ),
          plugins: undefined,
          workspaceSetup: undefined,
        });
      }
      const submittedBefore = structuredClone(preparedRevision.configuration);
      state.ready = true;
      await driver.prepareRevision(
        preparedRevision,
        staged === undefined ? context : staged.context,
      );

      const { rendered } = gatewayDocumentObject(
        objects,
        preparedRevision.agentId,
        preparedRevision.id,
      );
      const session = resourceRecord(rendered.session, "rendered session");
      const maintenance = resourceRecord(session.maintenance, "rendered session.maintenance");
      assert.equal(maintenance.maxDiskBytes, expectedBudget);
      assert.deepEqual(Object.keys(maintenance), ["maxDiskBytes"]);
      assert.equal(gatewayStateClaimStorage(objects, preparedRevision.agentId), expectedClaim);
      assert.deepEqual(
        preparedRevision.configuration,
        submittedBefore,
        "deriving session.maintenance.maxDiskBytes must not mutate the stored revision",
      );
    }
  }

  // Sibling session and maintenance keys stay intact when deriving maxDiskBytes.
  {
    const { driver, revision, objects, state, context } = workspaceSetupFixture(true, true);
    const updatedRevision = {
      ...revision,
      configuration: {
        ...structuredClone(revision.configuration),
        session: {
          dmScope: "per-channel-peer",
          maintenance: { maxEntries: 500, pruneAfter: "7d" },
        },
      },
    };
    state.ready = true;
    await driver.prepareRevision(updatedRevision, { ...context });
    const { rendered } = gatewayDocumentObject(
      objects,
      updatedRevision.agentId,
      updatedRevision.id,
    );
    assert.deepEqual(rendered.session, {
      dmScope: "per-channel-peer",
      maintenance: { maxEntries: 500, pruneAfter: "7d", maxDiskBytes: "5120mb" },
    });
  }

  // Explicit maxDiskBytes values (including falsy/disabling values) pass through verbatim.
  for (const explicit of ["2gb", 268435456, false, 0, null, ""] as const) {
    const { driver, revision, objects, state, context } = workspaceSetupFixture(false, true);
    const updatedRevision = {
      ...revision,
      configuration: {
        ...structuredClone(revision.configuration),
        session: {
          dmScope: "per-channel-peer",
          maintenance: { maxDiskBytes: explicit },
        },
      },
    };
    state.ready = true;
    await driver.prepareRevision(updatedRevision, { ...context });
    const { rendered } = gatewayDocumentObject(
      objects,
      updatedRevision.agentId,
      updatedRevision.id,
    );
    const session = resourceRecord(rendered.session, "rendered session");
    const maintenance = resourceRecord(session.maintenance, "rendered session.maintenance");
    assert.equal(maintenance.maxDiskBytes, explicit);
  }

  // Non-object session or session.maintenance shapes pass through untouched for OpenClaw validation.
  for (const malformed of [
    "invalid",
    null,
    ["not-an-object"],
    { maintenance: null },
    { maintenance: "invalid" },
    { maintenance: ["not-an-object"] },
  ] as const) {
    const { driver, revision, objects, state, context } = workspaceSetupFixture(false, true);
    const updatedRevision = {
      ...revision,
      configuration: {
        ...structuredClone(revision.configuration),
        session: structuredClone(malformed) as never,
      },
    };
    state.ready = true;
    await driver.prepareRevision(updatedRevision, { ...context });
    const { rendered } = gatewayDocumentObject(
      objects,
      updatedRevision.agentId,
      updatedRevision.id,
    );
    assert.deepEqual(rendered.session, malformed);
  }

  // Verification configurations without options.runtime provision no Gateway PVC and add no budget.
  {
    const { driver, revision, objects, state, context } = workspaceSetupFixture(false, false);
    const { workspaceSetup: _unused, ...contextWithoutSetup } = context;
    state.ready = true;
    await driver.prepareRevision(revision, {
      ...contextWithoutSetup,
    });
    const { rendered } = gatewayDocumentObject(objects, revision.agentId, revision.id);
    assert.equal(rendered.session, undefined);
  }
}

export async function checkGatewaySessionDiskBudgetRetainedClaim(t: TestContext) {
  for (const scenario of [
    "retained snapshot",
    "dedicated repair",
    "embedded repair",
    "embedded replacement",
  ]) {
    await t.test(scenario, async () => {
      const embedded = scenario.startsWith("embedded");
      const replacement = scenario === "embedded replacement";
      const retainedSnapshot = scenario === "retained snapshot";
      // Each restart retains Kubernetes objects but no controller write receipts.
      const start = (gatewayStorageSizeGiB: number, retained?: FixtureObjects) => {
        const fixture = workspaceSetupFixture(embedded, true, undefined, {
          runtime: {
            transportSecretPrefix: "transport",
            gatewayStorageClassName: "local-path",
            gatewayStorageSizeGiB,
          },
        });
        fixture.state.ready = true;
        for (const [key, object] of retained ?? []) {
          fixture.objects.set(key, structuredClone(object));
        }
        return fixture;
      };
      const original = start(10);
      const { revision, context } = original;
      assert.equal((await original.driver.prepareRevision(revision, context)).ready, true);
      const prior = gatewayDocumentObject(original.objects, revision.agentId, revision.id);
      assert.equal(gatewayStateClaimStorage(original.objects, revision.agentId), "10Gi");
      if (!replacement && !retainedSnapshot) {
        original.objects.delete(prior.key);
      }

      // With setup complete an embedded successor can report ready before the
      // normal PVC reconciliation step, while its predecessor is still running.
      const target = replacement
        ? { ...revision, id: `${revision.id}-next`, revision: revision.revision + 1 }
        : revision;
      const preparation = {
        ...context,
        workspaceSetup: { ...context.workspaceSetup, completed: true },
      };
      const drifted = start(1, original.objects);
      await assert.rejects(drifted.driver.prepareRevision(target, preparation), (error) => {
        const failure = drifted.driver.describePrepareRevisionFailure(error);
        if (retainedSnapshot) {
          assert.equal(failure.code, "REVISION_SNAPSHOT_CONFLICT");
          assert.equal(failure.stage, "gateway_config_map");
          return true;
        }
        assert.equal(failure.code, "KUBERNETES_OWNERSHIP_CONFLICT");
        assert.equal(failure.stage, "gateway_private_state_claim");
        assert.match(
          failure.message ?? "",
          /Refusing invalid PersistentVolumeClaim gateway-state-/,
        );
        return true;
      });
      const name = `gateway-${digest(target.agentId)}-rev-${digest(target.id)}`;
      assert.equal(
        drifted.records.some((object) => object.metadata.name === name),
        false,
      );
      if (retainedSnapshot) {
        assert.deepEqual(drifted.objects.get(prior.key), prior.configMap);
      } else {
        assert.equal(
          [...drifted.objects.keys()].some((key) => key.endsWith(`:${name}`)),
          false,
        );
      }

      const restored = start(10, drifted.objects);
      assert.equal((await restored.driver.prepareRevision(target, preparation)).ready, true);
      const recovered = gatewayDocumentObject(restored.objects, target.agentId, target.id);
      assert.deepEqual(recovered.rendered.session, { maintenance: { maxDiskBytes: "5120mb" } });
      if (replacement) {
        assert.deepEqual(restored.objects.get(prior.key), prior.configMap);
      } else {
        assert.equal(recovered.raw, prior.raw);
      }
    });
  }
}

export async function checkGatewaySnapshotSize(t: TestContext) {
  const { caBundle } = await harnessTlsFixture(t);
  const options = { executionCluster: { ...twoClusterOptions().executionCluster, caBundle } };
  const { driver, revision, context, state, objects, records } = workspaceSetupFixture(
    false,
    true,
    undefined,
    options,
  );
  Object.assign(driver, { executionApiClients: driver.apiClients });
  state.ready = true;
  const candidate = (responsePrefix: string) => ({
    ...revision,
    configuration: { ...revision.configuration, messages: { responsePrefix } },
  });
  const prepare = (responsePrefix: string) =>
    driver.prepareRevision(candidate(responsePrefix), context);
  const snapshot = () => gatewayDocumentObject(objects, revision.agentId, revision.id);
  await prepare("");
  const small = snapshot();
  const remaining = 1_048_576 - Buffer.byteLength(small.raw) - Buffer.byteLength(caBundle);
  const prefix = "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2);
  objects.delete(small.key);
  driver.admitRevision(candidate(prefix));
  const overflow = {
    name: "ConfigurationHarnessError",
    message: /Gateway ConfigMap.*1 MiB/,
  };
  assert.throws(() => driver.admitRevision(candidate(prefix + "x")), overflow);
  // The API knows that audit is enabled without holding the worker's audit target.
  const audited = workspaceSetupFixture(false, true, undefined, options, {
    gatewayRuntimeAuditEnabled: true,
  });
  assert.throws(() => audited.driver.admitRevision(candidate(prefix)), overflow);
  await prepare(prefix);
  const { key, configMap, raw, rendered } = snapshot();
  assert.equal(configMap.data?.["execution-ca.pem"], caBundle);
  assert.equal(Buffer.byteLength(raw) + Buffer.byteLength(caBundle), 1_048_576);

  // The previous renderer could store this revision without the derived setting.
  delete rendered.session;
  resourceRecord(rendered.messages, "Gateway messages").responsePrefix = prefix + "x";
  const previous = JSON.stringify(rendered);
  assert.ok(Buffer.byteLength(previous) + Buffer.byteLength(caBundle) < 1_048_576);
  objects.set(key, { ...configMap, data: { ...configMap.data, "openclaw.json": previous } });
  const writes = records.length;
  await prepare(prefix + "x");
  assert.equal(snapshot().raw, previous);
  objects.delete(key);
  await assert.rejects(prepare(prefix + "x"), (error) => {
    const failure = driver.describePrepareRevisionFailure(error);
    assert.equal(failure.code, "KUBERNETES_CONFIGURATION_INVALID");
    assert.equal(failure.stage, "gateway_config_map");
    assert.match(failure.message ?? "", /Gateway ConfigMap.*1 MiB/);
    return true;
  });
  assert.equal(
    records.slice(writes).some((record) => record.metadata.name === configMap.metadata.name),
    false,
  );
}

export async function checkGatewaySessionDiskBudgetImmutableAdoption() {
  // Existing immutable ConfigMaps rendered before this default (with or without sibling session keys)
  // are adopted on re-preparation without rewriting, while altered budgets and never-rendered
  // combinations are refused.
  for (const submittedSession of [
    undefined,
    { dmScope: "per-channel-peer" },
    { dmScope: "per-channel-peer", maintenance: { maxEntries: 500 } },
  ]) {
    const { driver, revision, objects, records, state, context } = workspaceSetupFixture(
      false,
      true,
    );
    const prepareContext = { ...context };
    const updatedRevision = {
      ...revision,
      configuration:
        submittedSession === undefined
          ? structuredClone(revision.configuration)
          : {
              ...structuredClone(revision.configuration),
              session: structuredClone(submittedSession),
            },
    };
    state.ready = true;
    assert.equal((await driver.prepareRevision(updatedRevision, prepareContext)).ready, true);
    const {
      key,
      configMap: current,
      rendered,
    } = gatewayDocumentObject(objects, updatedRevision.agentId, updatedRevision.id);
    const currentData = current.data ?? {};

    // Pre-budget post-996 document: gateway.bind is "lan", maxDiskBytes absent.
    const preBudget = structuredClone(rendered);
    if (submittedSession === undefined) {
      delete preBudget.session;
    } else {
      preBudget.session = structuredClone(submittedSession);
    }
    const keptPreBudget = {
      ...structuredClone(current),
      data: { ...currentData, "openclaw.json": JSON.stringify(preBudget) },
    };
    objects.set(key, structuredClone(keptPreBudget));
    const writes = records.length;
    assert.equal((await driver.prepareRevision(updatedRevision, prepareContext)).ready, true);
    assert.deepEqual(
      objects.get(key)?.data,
      keptPreBudget.data,
      "a pre-budget immutable ConfigMap stays intact",
    );
    assert.equal(
      records.slice(writes).some(({ kind }) => kind === "ConfigMap"),
      false,
      "an immutable Gateway ConfigMap is never rewritten",
    );

    // If repair re-prepares the same active revision after its pre-budget ConfigMap is missing
    // while the Gateway PVC is retained, Compute recreates the ConfigMap with the derived budget.
    objects.delete(key);
    const recreateWrites = records.length;
    assert.equal((await driver.prepareRevision(updatedRevision, prepareContext)).ready, true);
    assert.equal(
      records.slice(recreateWrites).some(({ kind }) => kind === "ConfigMap"),
      true,
      "missing Gateway ConfigMap is recreated during repair",
    );
    assert.deepEqual(
      gatewayDocumentObject(objects, updatedRevision.agentId, updatedRevision.id).rendered,
      rendered,
      "recreated Gateway ConfigMap applies the derived session.maintenance.maxDiskBytes budget",
    );
    assert.equal(
      gatewayStateClaimStorage(objects, updatedRevision.agentId),
      "10Gi",
      "retained Gateway PVC stays intact when the missing ConfigMap is recreated",
    );

    // Pre-996 pre-budget document: neither gateway.bind nor derived maxDiskBytes.
    const preLanAndBudget = structuredClone(preBudget);
    delete (preLanAndBudget.gateway as Record<string, unknown>).bind;
    const keptPreLan = {
      ...structuredClone(current),
      data: { ...currentData, "openclaw.json": JSON.stringify(preLanAndBudget) },
    };
    objects.set(key, structuredClone(keptPreLan));
    assert.equal((await driver.prepareRevision(updatedRevision, prepareContext)).ready, true);
    assert.deepEqual(objects.get(key)?.data, keptPreLan.data);

    // Altered derived budget is refused.
    const tamperedBudget = structuredClone(rendered);
    (
      (tamperedBudget.session as Record<string, unknown>).maintenance as Record<string, unknown>
    ).maxDiskBytes = "2048mb";
    objects.set(key, {
      ...structuredClone(current),
      data: { ...currentData, "openclaw.json": JSON.stringify(tamperedBudget) },
    });
    await assert.rejects(
      driver.prepareRevision(updatedRevision, prepareContext),
      /Refusing invalid immutable Kubernetes ConfigMap gateway-/,
    );

    // Never-rendered cross-product (derived budget present + gateway.bind absent) is refused.
    const impossibleCrossProduct = structuredClone(rendered);
    delete (impossibleCrossProduct.gateway as Record<string, unknown>).bind;
    objects.set(key, {
      ...structuredClone(current),
      data: { ...currentData, "openclaw.json": JSON.stringify(impossibleCrossProduct) },
    });
    await assert.rejects(
      driver.prepareRevision(updatedRevision, prepareContext),
      /Refusing invalid immutable Kubernetes ConfigMap gateway-/,
    );
  }

  // When an operator explicitly sets maxDiskBytes, an immutable ConfigMap dropping the whole
  // session object, dropping only the maxDiskBytes leaf, or altering the explicit value is refused.
  {
    const { driver, revision, objects, state, context } = workspaceSetupFixture(false, true);
    const prepareContext = { ...context };
    const updatedRevision = {
      ...revision,
      configuration: {
        ...structuredClone(revision.configuration),
        session: {
          dmScope: "per-channel-peer",
          maintenance: { maxEntries: 500, maxDiskBytes: "2gb" },
        },
      },
    };
    state.ready = true;
    await driver.prepareRevision(updatedRevision, prepareContext);
    const {
      key,
      configMap: current,
      rendered,
    } = gatewayDocumentObject(objects, updatedRevision.agentId, updatedRevision.id);
    const currentData = current.data ?? {};

    const droppedSession = structuredClone(rendered);
    delete droppedSession.session;

    const droppedLeafOnly = structuredClone(rendered);
    delete (
      (droppedLeafOnly.session as Record<string, unknown>).maintenance as Record<string, unknown>
    ).maxDiskBytes;

    const alteredExplicit = structuredClone(rendered);
    (
      (alteredExplicit.session as Record<string, unknown>).maintenance as Record<string, unknown>
    ).maxDiskBytes = "1gb";

    for (const candidate of [droppedSession, droppedLeafOnly, alteredExplicit]) {
      objects.set(key, {
        ...structuredClone(current),
        data: { ...currentData, "openclaw.json": JSON.stringify(candidate) },
      });
      await assert.rejects(
        driver.prepareRevision(updatedRevision, prepareContext),
        /Refusing invalid immutable Kubernetes ConfigMap gateway-/,
      );
    }
  }
}
