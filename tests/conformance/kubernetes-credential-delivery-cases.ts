import type {
  AgentRevision,
  ComputeRevisionContext,
  CredentialProxyDriver,
  SandboxDriver,
} from "../../packages/contracts/src/index.ts";
import type { createKubernetesClientConfiguration } from "../../apps/controller/src/drivers/kubernetes/client.ts";
import { workspaceSetupFixture } from "../helpers/kubernetes-workspace-setup.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  KubernetesComputeDriver,
  createKubernetesComputeDriver,
  kubernetesNamespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { CredentialSourceRevisionError } from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { withNativeAdminGateway } from "../helpers/harness-configuration.ts";
import {
  admitRevisionHarness,
  apiKeyAuth,
  patAuth,
  authContext,
  digest,
  gatewayRouting,
  options,
  routedRevision,
  tenant,
} from "../helpers/kubernetes-routed-scenarios.mjs";
import {
  observedResource,
  podTemplate,
  policyRules,
  renderedPolicies,
  resourceRecord,
  resourceRecords,
} from "../helpers/kubernetes-rendered-resources.ts";

type KubernetesSdk = Awaited<ReturnType<typeof createKubernetesClientConfiguration>>["sdk"];
type Deployment = Awaited<
  ReturnType<InstanceType<KubernetesSdk["AppsV1Api"]>["readNamespacedDeployment"]>
>;

type StagedProxyCalls = Pick<
  CredentialProxyDriver,
  "deployProxy" | "getDeploymentStatus" | "removeDeployment"
>;

export function createStagedCredentialRegistration<
  Sandbox extends Pick<SandboxDriver, "id" | "implementation">,
>(
  sandbox: Sandbox,
  overrides: Partial<StagedProxyCalls> & {
    configureDeployment(
      ...args: Parameters<CredentialProxyDriver["configureDeployment"]>
    ): Promise<void>;
  },
) {
  const { id, implementation } = sandbox;
  const proxy = {
    id,
    implementation,
    capability: "credential_proxy" as const,
    async deployProxy() {
      return {};
    },
    async getDeploymentStatus(): ReturnType<CredentialProxyDriver["getDeploymentStatus"]> {
      return { state: "ready" };
    },
    async removeDeployment() {},
    ...overrides,
  };
  return {
    ref: { id, implementation, configurationId: "a".repeat(64) },
    require(capability: "sandbox" | "credential_proxy") {
      return capability === "sandbox" ? sandbox : proxy;
    },
  };
}

export function checkExactAccountTokenEgress() {
  const driver = createKubernetesComputeDriver(
    options({
      runtime: {
        transportSecretPrefix: "transport",
        gatewayStorageClassName: "local-path",
      },
    }),
  );
  const revision: AgentRevision = {
    ...routedRevision(driver),
    id: "revision-account-token-1",
    namespaceId: tenant.id,
    agentId: "agent-account-token",
    servicePrincipalId: "service-principal-account-token",
    harnessAuth: apiKeyAuth,
  };
  const namespace = kubernetesNamespaceName(tenant.id);
  const digest = (value: string, length: number) =>
    createHash("sha256").update(value).digest("hex").slice(0, length);
  const policy = driver["agentAuthenticationNetworkPolicy"](revision, {
    name: namespace,
    plane: "execution",
  });

  // Login needs public HTTPS before readiness; candidate transport must remain closed until activation.
  assert.equal(policy.metadata.name, `allow-agent-auth-${digest(revision.agentId, 12)}`);
  assert.equal(
    policy.metadata.annotations?.["openclaw.dev/service-principal-id"],
    revision.servicePrincipalId,
  );
  const spec = policy.spec;
  assert.ok(spec);
  assert.deepEqual(spec.podSelector, {
    matchLabels: {
      "openclaw.dev/workload-role": "agent",
      "openclaw.dev/agent": revision.agentId,
      "openclaw.dev/revision": revision.id,
      "openclaw.dev/network-profile": "broad-egress-v1",
    },
  });
  assert.deepEqual(spec.policyTypes, ["Egress"]);
  assert.equal(spec.ingress, undefined);
  const runtime = driver["agentNetworkPolicies"](revision, {
    name: namespace,
    plane: "execution",
  })[1];
  assert.ok(runtime?.resource.spec);
  assert.deepEqual(spec.egress, runtime.resource.spec.egress);
  assert.deepEqual(spec.egress, [
    {
      ports: [{ protocol: "TCP", port: 443 }],
      to: [
        {
          ipBlock: {
            cidr: "0.0.0.0/0",
            except: [
              "10.0.0.0/8",
              "100.64.0.0/10",
              "172.16.0.0/12",
              "192.168.0.0/16",
              "169.254.0.0/16",
            ],
          },
        },
      ],
    },
  ]);
}

function concreteComputeDriver(driver: Pick<KubernetesComputeDriver, "prepareRevision">) {
  assert.ok(driver instanceof KubernetesComputeDriver);
  return driver;
}

export async function checkGatewayCredentialBindings() {
  const { driver, revision, context, records } = workspaceSetupFixture(false);
  const source = {
    kind: "credential_source" as const,
    namespaceId: revision.namespaceId,
    id: `cs_${randomUUID()}`,
  };
  const bound = {
    ...revision,
    gatewayTokenServiceInstanceId: randomUUID(),
    secretBindings: { SLACK_BOT_TOKEN: { source } },
  };
  await assert.rejects(
    driver.prepareRevision(bound, context),
    /does not match AgentRevision bindings/,
  );
  await assert.rejects(
    driver.prepareRevision(
      {
        ...bound,
        secretBindings: {
          SLACK_BOT_TOKEN: { source: { ...source, namespaceId: `ns_${randomUUID()}` } },
        },
      },
      context,
    ),
    /credential binding ownership is invalid/,
  );
  await assert.rejects(
    driver.prepareRevision({ ...bound, secretBindings: { OPENAI_API_KEY: { source } } }, context),
    /Secret bindings are invalid/,
  );
  assert.equal(records.length, 0, "invalid Gateway bindings must not write resources");
}

export async function checkGatewayCredentialAggregateLimit() {
  const fixture = workspaceSetupFixture(false);
  const driver = concreteComputeDriver(fixture.driver);
  const source = {
    kind: "credential_source" as const,
    namespaceId: fixture.revision.namespaceId,
    id: `cs_${randomUUID()}`,
  };
  // Each Source value is legal, but 17 aliases exceed one Kubernetes Secret.
  const values = Object.fromEntries(
    Array.from({ length: 17 }, (_, index) => [`GW_TOKEN_${index}`, "x".repeat(65_000)]),
  );
  const revision = {
    ...fixture.revision,
    gatewayTokenServiceInstanceId: randomUUID(),
    secretBindings: Object.fromEntries(Object.keys(values).map((name) => [name, { source }])),
  };
  await assert.rejects(
    driver.prepareRevision(revision, {
      ...authContext(revision),
      gatewayStartupCredentials: {
        async authorize() {},
        async resolve() {
          return Object.fromEntries(
            Object.entries(values).map(([name, value]) => [name, { value, sourceVersion: "v1" }]),
          );
        },
      },
    }),
    (error: unknown) => {
      if (!(error instanceof CredentialSourceRevisionError)) {
        return false;
      }
      assert.equal(error.code, "GATEWAY_CREDENTIAL_DELIVERY_REFUSED");
      assert.deepEqual(driver.describePrepareRevisionFailure(error), {
        code: "GATEWAY_CREDENTIAL_DELIVERY_REFUSED",
        stage: "gateway_secret_environment",
        errorClass: "CredentialSourceRevisionError",
        message: "The staged Gateway credentials exceed the Kubernetes Secret limit of 1 MiB.",
      });
      return true;
    },
  );
  assert.equal(
    fixture.records.some(
      ({ kind, metadata }) => kind === "Secret" && metadata.name.startsWith("gateway-secrets-"),
    ),
    false,
    "oversized credential material must not reach a Kubernetes Secret write",
  );
}

export async function checkPodModelCredentialPlacement(embedded: boolean) {
  const fixture = workspaceSetupFixture(embedded, false);
  await fixture.driver.prepareRevision(fixture.revision, authContext(fixture.revision));
  assertModelCredentialPlacement(fixture, embedded ? "gateway" : "agent", "OPENAI_API_KEY");
}

function assertModelCredentialPlacement(
  fixture: Pick<CredentialWorkspace, "objects" | "namespace" | "revision">,
  receiver: "gateway" | "agent",
  modelEnvironment: "OPENAI_API_KEY" | "CODEX_ACCESS_TOKEN",
) {
  const { objects, namespace, revision } = fixture;
  const owner = receiver === "gateway" ? "gateway" : "harness";
  const secretName = `${owner}-secrets-${digest(revision.agentId)}-${digest(revision.id)}`;
  const material = observedResource(objects.get(`Secret:${namespace}:${secretName}`), "Secret");
  assert.equal(material.metadata.namespace, namespace);
  assert.equal(material.metadata.name, secretName);
  const workloads = [...objects.values()].filter(({ kind }) => kind === "Deployment");
  assert.equal(workloads.length, receiver === "gateway" ? 1 : 2);
  let modelConsumers = 0;
  for (const workload of workloads) {
    const template = (workload.spec as Deployment["spec"])?.template;
    assert.ok(template?.spec, "each Deployment must have a Pod spec");
    const pod = template.spec;
    for (const container of [...pod.containers, ...(pod.initContainers ?? [])]) {
      for (const { name, value, valueFrom } of container.env ?? []) {
        const ref = valueFrom?.secretKeyRef;
        if (name === "OPENAI_API_KEY" || name === "CODEX_ACCESS_TOKEN") {
          assert.equal(name, modelEnvironment, `unexpected model variable on ${container.name}`);
          assert.ok(ref && value === undefined, `${name} must use a Secret reference`);
          assert.ok(pod.containers.includes(container), `${name} must not reach an init container`);
          assert.equal(container.name, receiver);
          assert.equal(template.metadata?.labels?.["openclaw.dev/workload-role"], receiver);
          assert.equal(workload.metadata.namespace, namespace);
          assert.equal(ref.name, secretName);
          assert.notEqual(ref.optional, true);
          assert.equal(ref.key, modelEnvironment);
          modelConsumers += 1;
        }
        if (!ref) {
          continue;
        }
        const secret = objects.get(`Secret:${workload.metadata.namespace}:${ref.name}`);
        assert.ok(secret, `${name} must resolve in the Pod namespace`);
        assert.ok(ref.key && secret.data?.[ref.key], `${name} must resolve a populated Secret key`);
        if (secret === material && ref.key === modelEnvironment) {
          assert.equal(name, modelEnvironment, `${name} must not alias ${modelEnvironment}`);
        }
      }
    }
  }
  assert.equal(modelConsumers, 1, `exactly one ${modelEnvironment} reference is required`);
  return material;
}

type CredentialWorkspace = {
  driver: Pick<KubernetesComputeDriver, "prepareRevision" | "stopRevision">;
  revision: AgentRevision;
  namespace: string;
  objects: Map<string, ReturnType<typeof observedResource>>;
  records: ReturnType<typeof observedResource>[];
  context: {
    harnessAuth: unknown;
    workspaceSetup: NonNullable<ComputeRevisionContext["workspaceSetup"]>;
  };
};
type ModelCredentialMethod = "api_key" | "codex_pat";

// The transport Secret can be replaced between admission and the projection read.
async function assertTransportSourceRefusals(
  { driver, revision, namespace, records }: CredentialWorkspace,
  transport: ReturnType<typeof observedResource>["metadata"],
  target: string,
) {
  const { name, uid } = transport;
  assert.ok(uid);
  const key = "app-server-token";
  const source = { name, uid, key, namespaceName: namespace };
  const compute = concreteComputeDriver(driver);
  const project = (backendRef: typeof source) =>
    compute["projectRuntimeSecrets"](revision, { name: namespace, plane: "execution" }, target, [
      { name: key, namespaceId: revision.namespaceId, agentId: revision.agentId, backendRef },
    ]);
  const before = records.length;
  await assert.rejects(
    project({ ...source, uid: "earlier-uid" }),
    /admitted Secret is unavailable/,
  );
  assert.equal(records.length, before, "a replaced source must not create a copy");
  await assert.rejects(
    project({ ...source, namespaceName: "another-tenant" }),
    /outside the admitted scope/,
  );
  assert.equal(records.length, before, "an out-of-scope source must not create a copy");
}

export async function checkDedicatedModelCredentialPreparation(method: ModelCredentialMethod) {
  const fixture: CredentialWorkspace = workspaceSetupFixture(false);
  const { namespace, objects, records } = fixture;
  const driver = concreteComputeDriver(fixture.driver);
  const harnessAuth = method === "api_key" ? apiKeyAuth : patAuth;
  const revision = { ...fixture.revision, compute: { ...fixture.revision.compute }, harnessAuth };
  admitRevisionHarness(driver, revision);

  const modelEnvironment = method === "api_key" ? "OPENAI_API_KEY" : "CODEX_ACCESS_TOKEN";
  const source = {
    kind: "credential_source",
    namespaceId: tenant.id,
    id: `cs_${randomUUID()}`,
  } as const;
  const preparedRevision: AgentRevision = {
    ...revision,
    gatewayTokenServiceInstanceId: harnessAuth.tokenServiceInstanceId,
    secretBindings: { SLACK_BOT_TOKEN: { source } },
  };
  const preparedContext: ComputeRevisionContext = {
    ...fixture.context,
    ...authContext(revision),
    gatewayStartupCredentials: {
      async authorize() {},
      async resolve() {
        return { SLACK_BOT_TOKEN: { value: "fixture-channel-token", sourceVersion: "v1" } };
      },
    },
  };
  await driver.prepareRevision(preparedRevision, preparedContext);
  const gatewayNamespace = kubernetesNamespaceName(tenant.id);
  assert.equal(gatewayNamespace, namespace);
  const values = [...objects.values()];
  function findResource(kind: string, prefix: string, expectedNamespace?: string) {
    return observedResource(
      values.find(
        (item) =>
          item.kind === kind &&
          item.metadata.name.startsWith(prefix) &&
          (expectedNamespace === undefined || item.metadata.namespace === expectedNamespace),
      ),
      kind,
    );
  }
  const gateway = findResource("Deployment", "gateway-");
  const harness = findResource("Deployment", "agent-");
  const gatewayPod = resourceRecord(podTemplate(gateway).spec, "Gateway Pod spec");
  const volumes = resourceRecords(gatewayPod.volumes, "Gateway volumes");
  const configurationVolume = volumes.find(({ name }) => name === "openclaw-configuration");
  const configurationName = asRecord(configurationVolume?.configMap)?.name;
  assert.equal(typeof configurationName, "string");
  const configuration = observedResource(
    values.find(
      ({ kind, metadata }) => kind === "ConfigMap" && metadata.name === configurationName,
    ),
    "ConfigMap",
  );
  const configurationJson = configuration.data?.["openclaw.json"];
  assert.ok(configurationJson);
  const nativeConfiguration: unknown = JSON.parse(configurationJson);
  const plugins = asRecord(asRecord(nativeConfiguration)?.plugins);
  const codex = asRecord(asRecord(plugins?.entries)?.codex);
  const appServer = asRecord(asRecord(codex?.config)?.appServer);
  const endpoint = driver.getGatewayEndpoint(preparedRevision);
  assert.ok(endpoint);
  assert.deepEqual(appServer?.nativeHookRelay, {
    url: endpoint.replace(/^wss:/, "https:") + "/node/__openclaw__/native-hook",
    credentialDirectory: "/home/node/.oce-native-hooks",
  });
  assert.equal(gateway.metadata.namespace, gatewayNamespace);
  assert.equal(harness.metadata.namespace, namespace);
  assert.equal(gatewayPod.automountServiceAccountToken, false);
  assert.equal(
    volumes.some(({ name }) => name === "openclaw-service-principal"),
    false,
  );
  const [gatewayContainer] = resourceRecords(gatewayPod.containers, "Gateway containers");
  assert.equal(gatewayContainer?.name, "gateway");
  const env = Object.fromEntries(
    resourceRecords(gatewayContainer?.env, "Gateway environment").map((entry) => {
      assert.ok(typeof entry.name === "string", "each environment entry has a name");
      return [entry.name, entry] as const;
    }),
  );
  assert.equal(
    env.APP_SERVER_URL?.value,
    `ws://agent-${digest(revision.agentId)}.${namespace}.svc:18790`,
  );
  assert.equal(env.OPENAI_API_KEY, undefined);
  const transport = findResource("Secret", "transport-", gatewayNamespace);
  assert.ok(transport.data);
  assert.deepEqual(Object.keys(transport.data), ["app-server-token"]);
  assert.deepEqual(asRecord(env.APP_SERVER_TOKEN?.valueFrom)?.secretKeyRef, {
    name: transport.metadata.name,
    key: "app-server-token",
  });
  const channel = findResource("Secret", "gateway-secrets-", gatewayNamespace);
  assert.deepEqual(channel.data, {
    SLACK_BOT_TOKEN: Buffer.from("fixture-channel-token").toString("base64"),
  });
  assert.deepEqual(asRecord(env.SLACK_BOT_TOKEN?.valueFrom)?.secretKeyRef, {
    name: channel.metadata.name,
    key: "SLACK_BOT_TOKEN",
    optional: false,
  });
  const prepared = { ...fixture, revision: preparedRevision };
  const material = assertModelCredentialPlacement(prepared, "agent", modelEnvironment);
  assert.ok(material.data);
  assert.deepEqual(Object.keys(material.data).sort(), [modelEnvironment, "app-server-token"]);
  assert.equal(JSON.stringify(harness).includes(channel.metadata.name), false);
  assert.equal(JSON.stringify(harness).includes("gateway-password"), false);
  assert.equal(
    material.data[modelEnvironment],
    Buffer.from("fixture-model-key").toString("base64"),
  );
  assert.equal(material.data["app-server-token"], transport.data["app-server-token"]);
  await assertTransportSourceRefusals(prepared, transport.metadata, material.metadata.name);

  // Refresh transport on retry without resolving the already staged model key again.
  const transportMarker = "test-transport";
  const rotatedTransport = Buffer.from(`rotated-${transportMarker}`).toString("base64");
  assert.notEqual(transport.data["app-server-token"], rotatedTransport);
  transport.data["app-server-token"] = rotatedTransport;
  await driver.prepareRevision(preparedRevision, {
    ...preparedContext,
    harnessStartupCredential: {
      async authorize() {},
      async resolve() {
        throw new Error("The model was already staged");
      },
    },
  });

  const retried = assertModelCredentialPlacement(prepared, "agent", modelEnvironment);
  assert.equal(retried.data?.[modelEnvironment], material.data[modelEnvironment]);
  assert.equal(retried.data?.["app-server-token"], rotatedTransport);

  const gatewayClaim = findResource("PersistentVolumeClaim", "gateway-state-");
  const harnessClaim = findResource("PersistentVolumeClaim", "workspace-");
  assert.equal(gatewayClaim.metadata.namespace, gatewayNamespace);
  assert.equal(harnessClaim.metadata.namespace, namespace);
  for (const record of records.filter((item) => item.kind !== "Secret")) {
    assert.equal(JSON.stringify(record).includes(transportMarker), false);
  }

  const policies = renderedPolicies(
    driver["agentNetworkPolicies"](preparedRevision, { name: namespace, plane: "execution" }),
  );
  const egress = policies.find(({ metadata }) => metadata.name.startsWith("allow-gateway-agent-"));
  const ingress = policies.find(({ metadata }) => metadata.name.startsWith("allow-agent-runtime-"));
  assert.ok(egress);
  assert.ok(ingress);
  assert.equal(egress.metadata.namespace, gatewayNamespace);
  assert.equal(ingress.metadata.namespace, namespace);
  const [egressPeer] = resourceRecords(
    policyRules(egress, "egress")[0]?.to,
    "Gateway egress peers",
  );
  const [ingressPeer] = resourceRecords(
    policyRules(ingress, "ingress")[0]?.from,
    "Harness ingress peers",
  );
  assert.deepEqual(asRecord(egressPeer?.namespaceSelector)?.matchLabels, {
    "kubernetes.io/metadata.name": namespace,
  });
  assert.deepEqual(asRecord(ingressPeer?.namespaceSelector)?.matchLabels, {
    "kubernetes.io/metadata.name": gatewayNamespace,
  });
  assert.equal(
    asRecord(asRecord(egressPeer?.podSelector)?.matchLabels)?.["openclaw.dev/revision"],
    revision.id,
  );
  assert.equal(
    asRecord(asRecord(ingressPeer?.podSelector)?.matchLabels)?.["openclaw.dev/agent"],
    revision.agentId,
  );
}

export async function checkStoppedRevisionCredentialCleanup(embedded: boolean) {
  const fixture: CredentialWorkspace = workspaceSetupFixture(embedded, true, undefined, {
    gatewayRouting,
  });
  const { driver, namespace, objects } = fixture;
  const revision = {
    ...fixture.revision,
    configuration: withNativeAdminGateway(
      fixture.revision.configuration,
      "https://agent.example.test",
    ),
  };
  const context: ComputeRevisionContext = {
    ...fixture.context,
    ...authContext(revision),
  };
  await driver.prepareRevision(revision, context);
  const agentDigest = digest(revision.agentId);
  const revisionDigest = digest(revision.id);
  const credentialCopy = `Secret:${embedded ? "gateway" : "harness"}-secrets-${agentDigest}-${revisionDigest}`;
  const revisionScoped = () =>
    [...objects.values()]
      .filter(
        ({ kind, metadata }) =>
          (kind === "Secret" || kind === "ConfigMap") && metadata.name.endsWith(revisionDigest),
      )
      .map(({ kind, metadata }) => `${kind}:${metadata.name}`)
      .sort();
  assert.ok(
    revisionScoped().includes(credentialCopy),
    "preparation projects the model credential into a per-revision Secret",
  );
  assert.ok(revisionScoped().includes(`ConfigMap:gateway-${agentDigest}-rev-${revisionDigest}`));
  assert.ok(
    revisionScoped().includes(`Secret:browser-delegation-${agentDigest}-${revisionDigest}`),
  );
  await driver.stopRevision(revision);
  // A stopped revision keeps no copy of its credentials; preparing it again re-projects them.
  assert.deepEqual(revisionScoped(), []);
  assert.ok(objects.has(`Namespace::${namespace}`));
  await driver.prepareRevision(revision, context);
  assert.ok(revisionScoped().includes(credentialCopy));
}
