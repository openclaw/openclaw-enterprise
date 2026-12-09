import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { RUNTIME_WRAPPER_COMMAND } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import {
  STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT,
  STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT,
} from "../../apps/controller/src/drivers/sandbox/strands-box/resources.ts";
import {
  KubernetesObjectApi,
  PatchStrategy,
  type KubernetesObject,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { ObjectSerializer } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/serializer.js";
import {
  providerEndpointFixture,
  tlsPinnedWorkspaceSetupCode,
} from "../fixtures/kubernetes-provider-endpoint.mjs";
import { selection } from "../fixtures/strands-box.ts";
import {
  apiKeyAuth,
  gatewayRouting,
  routedRevision,
  tenant,
} from "../helpers/kubernetes-routed-scenarios.mjs";

type Resource = KubernetesObject & {
  metadata: NonNullable<KubernetesObject["metadata"]>;
  spec?: { ingress?: unknown[]; egress?: unknown[]; publishNotReadyAddresses?: boolean };
  data?: Record<string, string>;
  binaryData?: Record<string, string>;
  immutable?: boolean;
};

type Context = Parameters<StrandsBoxSandboxDriver["provisionHarness"]>[0];
type Routing = ConstructorParameters<typeof StrandsBoxSandboxDriver>[1]["routing"];

function harness(
  prepared?: Context,
  routing: Routing = gatewayRouting,
  network: ConstructorParameters<typeof StrandsBoxSandboxDriver>[0]["policy"]["network"] = {
    endpoints: [{ host: "127.0.0.2", ports: [31443] }],
  },
) {
  const driver = new StrandsBoxSandboxDriver(
    {
      kubernetes: {
        seccompProfile: "strands.json",
        nodeSelector: { "kubernetes.io/arch": "arm64" },
        controlPlanePeer: { namespace: "controller", podLabels: { app: "controller" } },
      },
      policy: { network },
    },
    {
      id: prepared?.revision.sandboxDriverId ?? "strands",
      authentication: { mode: "inCluster" },
      dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
      routing,
    },
  );
  const revision =
    prepared?.revision ??
    routedRevision(
      { id: "kubernetes", implementation: "kubernetes" },
      { sandboxDriverId: driver.id },
    );
  const namespace =
    prepared?.namespace ?? ({ ...tenant, name: "execution", status: "ready" } as const);
  const ref = driver.harnessResource({ namespace, revision });
  const resources = new Map<string, Resource>();
  const reads = new Map<string, number>();
  const creates: string[] = [];
  const patches: Resource[] = [];
  const effects: {
    beforeRead?: (key: string, count: number) => void;
    beforeCreate?: (resource: Resource) => void;
    afterCreate?: (resource: Resource) => void;
    changeCreateResponse?: (resource: Resource) => void;
    beforePatch?: (current: Resource) => void;
    afterPatch?: (current: Resource) => void;
  } = {};
  const key = ({ kind, metadata }: Resource) => `${kind}/${metadata.name}`;
  const transport = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      name: "transport",
      labels: {
        "openclaw.dev/namespace": namespace.id,
        "openclaw.dev/agent": revision.agentId,
        "openclaw.dev/revision": revision.id,
      },
    },
    data: { token: Buffer.from("synthetic transport").toString("base64") },
  };
  resources.set(key(transport), transport);
  const notFound = () => Object.assign(new Error("not found"), { statusCode: 404 });
  const conflict = () => Object.assign(new Error("resource version conflict"), { statusCode: 409 });
  const response = (resource: Resource) => {
    const copy = structuredClone(resource);
    if (resource.kind === "NetworkPolicy" || resource.kind === "ConfigMap") {
      return ObjectSerializer.deserialize(copy, `V1${resource.kind}`);
    }
    return copy;
  };
  const client = {
    async read(reference: Resource) {
      const id = key(reference);
      const count = (reads.get(id) ?? 0) + 1;
      reads.set(id, count);
      effects.beforeRead?.(id, count);
      const resource = resources.get(id);
      if (!resource) {
        throw notFound();
      }
      return response(resource);
    },
    async create(resource: Resource) {
      const id = key(resource);
      creates.push(id);
      effects.beforeCreate?.(resource);
      assert.ok(!resources.has(id), "create must not overwrite an existing object");
      const stored: Resource =
        resource.kind === "NetworkPolicy"
          ? JSON.parse(JSON.stringify(ObjectSerializer.serialize(resource, "V1NetworkPolicy")))
          : structuredClone(resource);
      stored.metadata.uid = `uid-${id}`;
      stored.metadata.resourceVersion = "1";
      effects.afterCreate?.(stored);
      resources.set(id, stored);
      const returned = structuredClone(stored);
      effects.changeCreateResponse?.(returned);
      return response(returned);
    },
    async patch(
      patch: Resource,
      _pretty: string | undefined,
      _dryRun: string | undefined,
      _manager: string | undefined,
      _force: boolean | undefined,
      strategy: PatchStrategy,
    ) {
      patches.push(structuredClone(patch));
      assert.equal(strategy, PatchStrategy.MergePatch);
      const current = resources.get(key(patch));
      assert.ok(current);
      effects.beforePatch?.(current);
      if (
        patch.metadata.uid !== current.metadata.uid ||
        patch.metadata.resourceVersion !== current.metadata.resourceVersion
      ) {
        throw conflict();
      }
      if (patch.metadata.annotations) {
        current.metadata.annotations = {
          ...current.metadata.annotations,
          ...patch.metadata.annotations,
        };
      }
      current.spec = { ...current.spec, ...patch.spec };
      current.metadata.resourceVersion = "2";
      effects.afterPatch?.(current);
      return ObjectSerializer.deserialize(structuredClone(current), "V1NetworkPolicy");
    },
  };
  Object.setPrototypeOf(client, KubernetesObjectApi.prototype);
  const context: Context = {
    namespace,
    revision,
    kubernetes: client,
    signal: new AbortController().signal,
    requirements: prepared?.requirements ?? {
      image: "fixture.invalid/box:synthetic",
      loginMode: "api_key",
      command: [...RUNTIME_WRAPPER_COMMAND, "process.exitCode = 0"],
      credentialAttachments: [],
      retainedDirectories: [],
      workspaceMounts: [
        {
          mountPath: "/home/node/workspace",
          readOnly: false,
          claimName: "fixture",
          subPath: "workspace",
        },
      ],
      environment: [
        { name: "APP_SERVER_PORT", value: "18789" },
        {
          name: "APP_SERVER_TOKEN",
          valueFrom: { secretKeyRef: { name: "transport", key: "token" } },
        },
      ],
      files: [],
      labels: {},
    },
  };
  return {
    ref,
    context,
    resources,
    creates,
    patches,
    effects,
    configMap: `ConfigMap/${ref.resourceName}`,
    deployment: `Deployment/${ref.resourceName}`,
    policy: `NetworkPolicy/${ref.resourceName}`,
    provision: () => driver.provisionHarness(context),
    endpoint: () => driver.harnessEndpoint(context),
  };
}

function endpoint(cidr: string) {
  return { to: [{ ipBlock: { cidr } }], ports: [{ protocol: "TCP", port: 31443 }] };
}

test("Strands Box adopts wire policy and refreshes only stale endpoint addresses", async () => {
  const f = harness();
  assert.deepEqual(await f.provision(), f.ref);
  const policy = f.resources.get(f.policy);
  assert.ok(policy?.spec?.egress);
  assert.deepEqual(policy.spec.egress.at(-1), endpoint("127.0.0.2/32"));
  assert.deepEqual(await f.provision(), f.ref);
  assert.equal(f.patches.length, 0);

  policy.spec.egress.splice(-1, 1, endpoint("127.0.0.1/32"));
  const staticEgress = policy.spec.egress.slice(0, -1);
  const ingress = structuredClone(policy.spec.ingress);
  f.resources.delete("Secret/transport");
  assert.deepEqual(await f.provision(), f.ref);
  assert.equal(f.patches.length, 1);
  assert.deepEqual(f.patches[0]?.spec, { egress: [...staticEgress, endpoint("127.0.0.2/32")] });
  assert.deepEqual(policy.spec.ingress, ingress);
});

for (const direction of ["ingress", "egress"] as const) {
  test(`Strands Box refuses an allow-all ${direction} rule without patching`, async () => {
    const f = harness();
    await f.provision();
    const spec = f.resources.get(f.policy)?.spec;
    assert.ok(spec?.egress && spec.ingress);
    spec.egress.splice(-1, 1, endpoint("127.0.0.1/32"));
    spec[direction]!.push({});
    await assert.rejects(f.provision(), /NetworkPolicy/);
    assert.deepEqual(f.patches, []);
  });
}

for (const [description, rule] of [
  ["a CIDR range", endpoint("127.0.0.0/24")],
  [
    "an additional peer",
    { ...endpoint("127.0.0.1/32"), to: [...endpoint("127.0.0.1/32").to, { podSelector: {} }] },
  ],
  [
    "a port range",
    { ...endpoint("127.0.0.1/32"), ports: [{ protocol: "TCP", port: 31443, endPort: 31444 }] },
  ],
] as const) {
  test(`Strands Box refuses a previous endpoint rule with ${description}`, async () => {
    const f = harness();
    await f.provision();
    const spec = f.resources.get(f.policy)?.spec;
    assert.ok(spec?.egress);
    spec.egress.splice(-1, 1, structuredClone(rule));
    await assert.rejects(f.provision(), /endpoint rule/);
    assert.deepEqual(f.patches, []);
  });
}

test("Strands Box stops before workload creation when admission broadens the created policy", async () => {
  const f = harness();
  f.effects.afterCreate = (resource) => {
    if (resource.kind === "NetworkPolicy") {
      // A mutating admission webhook can add this valid allow-all rule before storage.
      resource.spec!.egress!.push({});
    }
  };
  await assert.rejects(f.provision(), /NetworkPolicy/);
  assert.ok(f.resources.has(f.policy));
  assert.ok(!f.creates.includes(f.deployment));
  assert.deepEqual(f.patches, []);
});

test("Strands Box refuses a policy broadened by admission during endpoint refresh", async () => {
  const f = harness();
  await f.provision();
  const policy = f.resources.get(f.policy);
  assert.ok(policy?.spec?.egress);
  policy.spec.egress.splice(-1, 1, endpoint("127.0.0.1/32"));
  f.effects.afterPatch = (current) => {
    current.spec!.ingress!.push({});
  };

  await assert.rejects(f.provision(), /NetworkPolicy/);
  assert.equal(f.patches.length, 1);
  assert.deepEqual(policy.spec.ingress?.at(-1), {});
});

test("Strands Box endpoint refresh does not overwrite a newer policy version", async () => {
  const f = harness();
  await f.provision();
  const policy = f.resources.get(f.policy);
  assert.ok(policy?.spec?.egress);
  const stale = endpoint("127.0.0.1/32");
  policy.spec.egress.splice(-1, 1, stale);
  f.effects.beforePatch = (current) => {
    current.metadata.resourceVersion = "3";
    current.spec!.egress!.push({});
  };
  await assert.rejects(f.provision(), { statusCode: 409 });
  assert.equal(f.patches.length, 1);
  assert.deepEqual(policy.spec.egress.slice(-2), [stale, {}]);
});

test("Strands Box refuses a foreign ConfigMap that appears after preflight", async () => {
  const f = harness();
  f.effects.beforeRead = (key, count) => {
    if (key === f.configMap && count === 2) {
      f.resources.set(key, {
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name: f.ref.resourceName, namespace: f.ref.namespaceName },
      });
    }
  };
  await assert.rejects(f.provision(), /ownership/);
  assert.deepEqual(f.creates, []);
  assert.ok(!f.resources.has(f.deployment));
});

test("Strands Box reuses matching ConfigMap created after preflight", async () => {
  const source = harness();
  await source.provision();
  const configMap = source.resources.get(source.configMap);
  assert.ok(configMap);

  const f = harness();
  f.effects.beforeRead = (key, count) => {
    if (key === f.configMap && count === 2) {
      f.resources.set(key, configMap);
    }
  };
  assert.deepEqual(await f.provision(), f.ref);
  assert.ok(!f.creates.includes(f.configMap));
  assert.ok(f.creates.includes(f.deployment));
});

test("Strands Box resumes a receiver from the previous Worker's immutable ConfigMap", async () => {
  const routing: Routing = {
    hostname: "agents.example.internal",
    gatewayName: "oce-agent-gateways",
    gatewayNamespace: "openclaw-system",
    envoyNamespace: "envoy-gateway-system",
  };
  // Use Compute's actual split workspace launch and its revision-owned setup and transport Secrets.
  const fixture = providerEndpointFixture({
    servicePrincipalCredentials: { mode: "disabled" },
    gatewayRouting: routing,
  });
  Object.assign(fixture.sandbox, { implementation: "strands-box" });
  Object.assign(fixture.revision.compute, {
    admission: fixture.driver.admitRevision(fixture.revision),
  });
  await fixture.prepare();
  fixture.setGatewayServing();
  fixture.setSetupAvailable(true);
  fixture.observePods([fixture.pod("ready")]);
  assert.equal((await fixture.prepare()).ready, true);
  const prepared: Context = fixture.provisions[0]!;
  const f = harness(prepared, routing);
  for (const name of ["OPENCLAW_NODE_SETUP_CODE", "APP_SERVER_TOKEN"]) {
    const entry = prepared.requirements.environment.find((item) => item.name === name);
    assert.ok(entry && "valueFrom" in entry);
    const { name: secretName, key } = entry.valueFrom.secretKeyRef;
    const secret = await fixture.core.readNamespacedSecret({ name: secretName });
    assert.ok(secret.metadata);
    assert.equal(secret.metadata.namespace, prepared.namespace.name);
    const data: Record<string, string> = { ...secret.data };
    if (name === "OPENCLAW_NODE_SETUP_CODE") {
      const { namespaceId, agentId } = prepared.revision;
      const url = `wss://${routing.hostname}/namespaces/${namespaceId}/agents/${agentId}/node`;
      const setup = tlsPinnedWorkspaceSetupCode(url, Date.now() + 600_000);
      data[key] = Buffer.from(setup).toString("base64");
    }
    f.resources.set(`Secret/${secretName}`, { ...secret, metadata: secret.metadata, data });
  }

  // Interrupt preparation after the ConfigMap, before any Service or Deployment was created.
  const interrupted = new Error("Worker interrupted");
  f.effects.beforeCreate = (resource) => {
    if (resource.kind === "Service") {
      throw interrupted;
    }
  };
  await assert.rejects(f.provision(), interrupted);
  delete f.effects.beforeCreate;
  const map = f.resources.get(f.configMap);
  assert.ok(map?.immutable && map.data?.["workload.json"]);
  assert.ok(!f.resources.has(f.deployment));

  // Seed the exact previous wire layout independently of the current Gateway rule builder.
  const manifest: Record<string, unknown> = JSON.parse(map.data["workload.json"]);
  manifest.gateway = {
    host: "agents.example.internal",
    port: 443,
    egress: {
      to: [
        {
          namespaceSelector: {
            matchLabels: { "kubernetes.io/metadata.name": "envoy-gateway-system" },
          },
          podSelector: {
            matchLabels: {
              "app.kubernetes.io/component": "proxy",
              "app.kubernetes.io/managed-by": "envoy-gateway",
              "app.kubernetes.io/name": "envoy",
              "gateway.envoyproxy.io/owning-gateway-namespace": "openclaw-system",
              "gateway.envoyproxy.io/owning-gateway-name": "oce-agent-gateways",
            },
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 10443 }],
    },
  };
  const previous = JSON.stringify(manifest);
  f.resources.set(f.configMap, { ...map, data: { ...map.data, "workload.json": previous } });
  const created = f.creates.length;
  assert.deepEqual(await f.provision(), f.ref);
  assert.ok(f.resources.has(f.deployment));
  assert.ok(!f.creates.slice(created).includes(f.configMap));
  assert.ok(f.resources.get(f.configMap)?.data?.["workload.json"] === previous);
});

test("Strands Box refuses a deleting ConfigMap with matching revision metadata", async () => {
  const f = harness();
  await f.provision();
  f.resources.delete(f.deployment);
  const configMap = f.resources.get(f.configMap);
  assert.ok(configMap);
  configMap.metadata.deletionTimestamp = new Date("2026-11-24T00:00:00Z");
  const created = f.creates.length;

  await assert.rejects(f.provision(), /not adoptable/);
  assert.equal(f.creates.length, created);
  assert.deepEqual(f.patches, []);
});

test("Strands Box refuses policy drift introduced after successful preflight", async () => {
  const f = harness();
  await f.provision();
  f.resources.delete(f.deployment);
  const policy = f.resources.get(f.policy);
  assert.ok(policy?.spec?.ingress);
  f.effects.beforeRead = (key, count) => {
    // The first preparation read each resource twice. The next preflight sees the
    // original policy, and the following read sees an independently broadened rule.
    if (key === f.policy && count === 4) {
      policy.spec!.ingress!.push({});
    }
  };
  await assert.rejects(f.provision(), /NetworkPolicy/);
  assert.deepEqual(f.patches, []);
  assert.ok(!f.resources.has(f.deployment));
});

test("Strands Box refuses a created ConfigMap when admission changes the mounted policy", async () => {
  const f = harness();
  f.effects.afterCreate = (resource) => {
    if (resource.kind === "ConfigMap") {
      assert.ok(resource.data?.["policy.dw"]);
      resource.data["policy.dw"] += "\n// changed during admission";
    }
  };
  await assert.rejects(f.provision(), /ConfigMap differs/);
  assert.deepEqual(f.creates, [f.configMap]);
  assert.ok(!f.resources.has(f.deployment));
});

test("Strands Box refuses a created Service when admission removes its revision label", async () => {
  const f = harness();
  f.effects.afterCreate = (resource) => {
    if (resource.kind === "Service") {
      delete resource.metadata.labels!["openclaw.dev/revision"];
    }
  };
  await assert.rejects(f.provision(), /ownership/);
  assert.ok(!f.resources.has(f.deployment));
});

test("Strands Box checks the Harness Service before deployment and again during discovery", async () => {
  const f = harness();
  f.effects.afterCreate = (resource) => {
    if (resource.kind === "Service" && resource.metadata.name === f.ref.resourceName) {
      Object.assign(resource.spec!, {
        type: "ClusterIP",
        clusterIP: "10.0.0.1",
        publishNotReadyAddresses: true,
      });
    }
  };

  await assert.rejects(f.provision(), /Harness Service differs/);
  const service = f.resources.get(`Service/${f.ref.resourceName}`);
  assert.ok(service?.spec);
  await assert.rejects(f.provision(), /Harness Service differs/);
  assert.ok(!f.creates.includes(f.deployment));

  // Recovery accepts Kubernetes defaults and an assigned address.
  service.spec.publishNotReadyAddresses = false;
  assert.deepEqual(await f.provision(), f.ref);

  // Discovery must still check the live route after successful preparation.
  service.spec.publishNotReadyAddresses = true;
  await assert.rejects(f.endpoint(), /Harness Service differs/);
});

test("Strands Box refuses a repaired diagnostic Service that excludes unready Pods", async () => {
  const f = harness();
  await f.provision();
  const deployment = structuredClone(f.resources.get(f.deployment));
  assert.ok(deployment);
  const diagnostic = `Service/${f.ref.resourceName}-status`;
  assert.ok(f.resources.delete(diagnostic));
  f.effects.afterCreate = (resource) => {
    if (resource.kind === "Service") {
      resource.spec!.publishNotReadyAddresses = false;
    }
  };

  await assert.rejects(f.provision(), /Harness Service differs/);
  assert.ok(f.resources.has(diagnostic));
  assert.deepEqual(f.resources.get(f.deployment), deployment);
});

test("Strands Box creates both requested Services before the Deployment", async () => {
  const f = harness();
  assert.deepEqual(await f.provision(), f.ref);
  const service = `Service/${f.ref.resourceName}`;
  const diagnostic = `${service}-status`;
  const beforeDeployment = f.creates.slice(0, f.creates.indexOf(f.deployment));
  assert.ok(beforeDeployment.includes(service));
  assert.ok(beforeDeployment.includes(diagnostic));
  assert.ok(f.resources.has(f.deployment));

  // Maintenance can restore the missing diagnostic Service without a new Deployment.
  assert.ok(f.resources.delete(diagnostic));
  const previous = f.creates.length;
  assert.deepEqual(await f.provision(), f.ref);
  assert.deepEqual(f.creates.slice(previous), [diagnostic]);
});

for (const change of ["Service name", "ConfigMap name", "kind", "namespace"] as const) {
  test(`Strands Box refuses a create response with the wrong ${change} before deployment`, async () => {
    const f = harness();
    f.effects.changeCreateResponse = (resource) => {
      if (change === "ConfigMap name") {
        if (resource.kind === "ConfigMap") {
          resource.metadata.name = `${f.ref.resourceName}-listener`;
        }
      } else if (resource.kind === "Service" && resource.metadata.name === f.ref.resourceName) {
        if (change === "Service name") {
          resource.metadata.name = `${f.ref.resourceName}-status`;
        } else if (change === "kind") {
          resource.kind = "ConfigMap";
        } else {
          resource.metadata.namespace = "other-namespace";
        }
      }
    };
    await assert.rejects(f.provision(), /resource identity differs/);
    assert.ok(!f.creates.includes(f.deployment));
  });
}

test("Strands Box refuses the ordinary Service as the diagnostic create response during maintenance", async () => {
  const f = harness();
  await f.provision();
  const diagnostic = `Service/${f.ref.resourceName}-status`;
  assert.ok(f.resources.delete(diagnostic));
  f.effects.changeCreateResponse = (resource) => {
    assert.equal(resource.kind, "Service");
    assert.equal(resource.metadata.name, `${f.ref.resourceName}-status`);
    resource.metadata.name = f.ref.resourceName;
  };
  await assert.rejects(f.provision(), /resource identity differs/);
  assert.equal(f.creates.at(-1), diagnostic);
});

for (const change of ["mutable", "binary data"] as const) {
  test(`Strands Box refuses a ConfigMap with matching metadata but ${change}`, async () => {
    const f = harness();
    await f.provision();
    f.resources.delete(f.deployment);
    const map = f.resources.get(f.configMap);
    assert.ok(map);
    // A replacement can copy the labels and annotation of the original immutable map.
    const replacement = structuredClone(map);
    replacement.metadata.uid = "replacement";
    if (change === "mutable") {
      replacement.immutable = false;
    } else {
      replacement.binaryData = { extra: Buffer.from("extra").toString("base64") };
    }
    f.resources.set(f.configMap, replacement);
    const created = f.creates.length;
    await assert.rejects(f.provision(), /ConfigMap differs/);
    assert.equal(f.creates.length, created);
    assert.deepEqual(f.patches, []);
  });
}

test("Strands Box checks the ConfigMap found after a create conflict", async () => {
  const source = harness();
  await source.provision();
  const map = source.resources.get(source.configMap);
  assert.ok(map?.data?.["workload.json"]);
  map.data["workload.json"] = "{}";

  const f = harness();
  f.effects.beforeCreate = (resource) => {
    if (resource.kind === "ConfigMap") {
      // A competing writer won the name after the last read, before our create.
      f.resources.set(f.configMap, map);
      throw Object.assign(new Error("already exists"), { statusCode: 409 });
    }
  };
  await assert.rejects(f.provision(), /ConfigMap differs/);
  assert.deepEqual(f.creates, [f.configMap]);
  assert.ok(!f.resources.has(f.deployment));
});

test("Strands Box public-https-443 provisions, adopts, and refuses tampered ipBlock.except rules without DNS lookups", async () => {
  // Empty excludedCidrs array [] and IPv4-mapped IPv6 CIDRs are refused under public-https-443.
  for (const excludedCidrs of [[], ["::ffff:0:0/96"], ["::ffff:10.0.0.0/104"]]) {
    assert.throws(
      () =>
        harness(undefined, gatewayRouting, {
          endpoints: [{ host: "unresolvable.invalid", ports: [443] }],
          egressMode: "public-https-443",
          excludedCidrs,
        }),
      { name: "ConfigurationValidationError" },
    );
  }

  // Omitted excludedCidrs succeeds under public-https-443 and applies all built-in IPv4/IPv6 exclusions.
  const builtInOnly = harness(undefined, gatewayRouting, {
    endpoints: [{ host: "unresolvable.invalid", ports: [443] }],
    egressMode: "public-https-443",
  });
  await builtInOnly.provision();
  const builtInPolicy = builtInOnly.resources.get(builtInOnly.policy);
  assert.ok(builtInPolicy?.spec?.egress);
  const builtInIpRules = builtInPolicy.spec.egress.filter(
    (rule) =>
      Array.isArray((rule as { to?: unknown[] }).to) &&
      (rule as { to: { ipBlock?: unknown }[] }).to.some((peer) => peer.ipBlock !== undefined),
  );
  assert.deepEqual(builtInIpRules, [
    {
      to: [
        { ipBlock: { cidr: "0.0.0.0/0", except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT] } },
      ],
      ports: [{ protocol: "TCP", port: 443 }],
    },
    {
      to: [{ ipBlock: { cidr: "::/0", except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT] } }],
      ports: [{ protocol: "TCP", port: 443 }],
    },
  ]);
  await builtInOnly.provision();
  assert.deepEqual(builtInOnly.patches, []);

  // Cross-mode fail-closed check: a NetworkPolicy carrying /32 rules cannot be adopted under public-https-443.
  const stalePinned = structuredClone(builtInPolicy);
  stalePinned.spec!.egress = [
    ...stalePinned.spec!.egress!.filter(
      (rule) =>
        !Array.isArray((rule as { to?: unknown[] }).to) ||
        !(rule as { to: { ipBlock?: unknown }[] }).to.some((peer) => peer.ipBlock !== undefined),
    ),
    { to: [{ ipBlock: { cidr: "192.0.2.1/32" } }], ports: [{ protocol: "TCP", port: 443 }] },
  ];
  builtInOnly.resources.set(builtInOnly.policy, stalePinned);
  await assert.rejects(builtInOnly.provision(), /public-https-443 egress rules differ/);

  // Optional excludedCidrs are appended cleanly to the built-in ranges.
  const f = harness(undefined, gatewayRouting, {
    endpoints: [{ host: "unresolvable.invalid", ports: [443] }],
    egressMode: "public-https-443",
    excludedCidrs: ["11.64.0.0/16", "198.19.0.0/16"],
  });

  // Provisioning with an unresolvable host succeeds because public-https-443 skips DNS lookup().
  await f.provision();
  const storedPolicy = f.resources.get(f.policy);
  assert.ok(storedPolicy?.spec?.egress);
  const ipRules = storedPolicy.spec.egress.filter(
    (rule) =>
      Array.isArray((rule as { to?: unknown[] }).to) &&
      (rule as { to: { ipBlock?: unknown }[] }).to.some((peer) => peer.ipBlock !== undefined),
  );
  assert.deepEqual(ipRules, [
    {
      to: [
        {
          ipBlock: {
            cidr: "0.0.0.0/0",
            except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT, "11.64.0.0/16", "198.19.0.0/16"],
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 443 }],
    },
    {
      to: [
        {
          ipBlock: {
            cidr: "::/0",
            except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT],
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 443 }],
    },
  ]);

  // Adoption of retained deployment succeeds cleanly with zero patches.
  await f.provision();
  assert.deepEqual(f.patches, []);

  // Tampering with ipBlock.except fails adoption closed!
  const tampered = structuredClone(storedPolicy);
  const ipv4Rule = tampered.spec!.egress!.find(
    (rule) =>
      (rule as { to?: { ipBlock?: { cidr?: string } }[] }).to?.[0]?.ipBlock?.cidr === "0.0.0.0/0",
  ) as { to: [{ ipBlock: { except: string[] } }] };
  ipv4Rule.to[0].ipBlock.except = ["10.0.0.0/8"];
  f.resources.set(f.policy, tampered);
  await assert.rejects(f.provision(), /public-https-443 egress rules differ/);

  // Cross-mode fail-closed check (reverse): a NetworkPolicy with 0.0.0.0/0 public-https-443 rules
  // cannot be adopted under pinned-endpoints (receiver default).
  const pinnedReceiver = harness();
  await pinnedReceiver.provision();
  const pinnedPolicy = structuredClone(pinnedReceiver.resources.get(pinnedReceiver.policy)!);
  pinnedPolicy.spec!.egress = [
    ...pinnedPolicy.spec!.egress!.filter(
      (rule) =>
        !Array.isArray((rule as { to?: unknown[] }).to) ||
        !(rule as { to: { ipBlock?: unknown }[] }).to.some((peer) => peer.ipBlock !== undefined),
    ),
    {
      to: [
        { ipBlock: { cidr: "0.0.0.0/0", except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT] } },
      ],
      ports: [{ protocol: "TCP", port: 443 }],
    },
  ];
  pinnedReceiver.resources.set(pinnedReceiver.policy, pinnedPolicy);
  await assert.rejects(pinnedReceiver.provision(), /endpoint rule differs/);
});

test("Strands Box recovers an interrupted receiver with the pinned endpoint policy hash", async () => {
  const preChangeOptions = {
    kubernetes: {
      seccompProfile: "strands.json",
      nodeSelector: { "kubernetes.io/arch": "arm64" },
      controlPlanePeer: { namespace: "controller", podLabels: { app: "controller" } },
    },
    policy: {
      network: {
        endpoints: [{ host: "127.0.0.2", ports: [31443] }],
      },
    },
  };
  const dns = { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } };
  const f = harness();
  const expectedPreChangeHash = createHash("sha256")
    .update(JSON.stringify([4, f.context.requirements, preChangeOptions, dns, gatewayRouting]))
    .digest("hex");

  // Simulate an interrupted preparation that created the immutable ConfigMap and NetworkPolicy before upgrade.
  f.effects.beforeCreate = (resource) => {
    if (resource.kind === "Deployment") {
      throw new Error("simulated interruption before Deployment create");
    }
  };
  await assert.rejects(f.provision(), /simulated interruption/);
  const retainedConfigMap = f.resources.get(f.configMap);
  assert.equal(
    retainedConfigMap?.metadata.annotations?.["openclaw.dev/strands-box-input-sha256"],
    expectedPreChangeHash,
  );
  assert.ok(!f.resources.has(f.deployment));

  // Retrying adopts the retained ConfigMap and completes preparation.
  delete f.effects.beforeCreate;
  assert.deepEqual(await f.provision(), f.ref);
  assert.equal(
    f.resources.get(f.deployment)?.metadata.annotations?.["openclaw.dev/strands-box-input-sha256"],
    expectedPreChangeHash,
  );
  assert.equal(
    f.resources.get(f.policy)?.metadata.annotations?.["openclaw.dev/strands-box-input-sha256"],
    expectedPreChangeHash,
  );

  // Explicit egressMode: "pinned-endpoints" produces the identical pre-change hash.
  const explicitPinned = harness(f.context, gatewayRouting, {
    endpoints: [{ host: "127.0.0.2", ports: [31443] }],
    egressMode: "pinned-endpoints",
  });
  for (const [id, resource] of f.resources.entries()) {
    explicitPinned.resources.set(id, structuredClone(resource));
  }
  assert.deepEqual(await explicitPinned.provision(), explicitPinned.ref);
  assert.deepEqual(explicitPinned.creates, []);
  assert.deepEqual(explicitPinned.patches, []);

  // Tampering with the retained hash still fails requireAdoptable closed.
  const tamperedDeployment = structuredClone(f.resources.get(f.deployment)!);
  tamperedDeployment.metadata.annotations!["openclaw.dev/strands-box-input-sha256"] = "0".repeat(
    64,
  );
  f.resources.set(f.deployment, tamperedDeployment);
  await assert.rejects(f.provision(), /is not adoptable/);
});

test("Strands Box updates retained and interrupted stock deployments from pinned egress and refuses changed policies", async () => {
  const fixture = providerEndpointFixture({
    servicePrincipalCredentials: { mode: "disabled" },
    revisionOverrides: {
      harnessAuth: { ...apiKeyAuth, startup: { delivery: "interceptor", loginMode: "api_key" } },
    },
    gatewayRouting,
  });
  Object.assign(fixture.sandbox, { implementation: "strands-box" });
  Object.assign(fixture.revision.compute, {
    admission: fixture.driver.admitRevision(fixture.revision),
  });
  await fixture.prepare();
  fixture.setGatewayServing();
  fixture.setSetupAvailable(true);
  fixture.observePods([fixture.pod("ready")]);
  assert.equal((await fixture.prepare()).ready, true);
  const prepared: Context = fixture.provisions[0]!;
  const stockSecrets = new Map<string, Resource>();
  for (const name of ["OPENCLAW_NODE_SETUP_CODE", "APP_SERVER_TOKEN"]) {
    const entry = prepared.requirements.environment.find((item) => item.name === name);
    assert.ok(entry && "valueFrom" in entry);
    const { name: secretName, key } = entry.valueFrom.secretKeyRef;
    const secret = await fixture.core.readNamespacedSecret({ name: secretName });
    assert.ok(secret.metadata);
    const data: Record<string, string> = { ...secret.data };
    if (name === "OPENCLAW_NODE_SETUP_CODE") {
      const { namespaceId, agentId } = prepared.revision;
      const url = `wss://${gatewayRouting.hostname}/namespaces/${namespaceId}/agents/${agentId}/node`;
      data[key] = Buffer.from(tlsPinnedWorkspaceSetupCode(url, Date.now() + 600_000)).toString(
        "base64",
      );
    }
    stockSecrets.set(`Secret/${secretName}`, { ...secret, metadata: secret.metadata, data });
  }
  const dns = { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } };
  const preChangeStockOptions = selection(prepared.namespace.name);
  const expectedPreChangeHash = createHash("sha256")
    .update(JSON.stringify([4, prepared.requirements, preChangeStockOptions, dns, gatewayRouting]))
    .digest("hex");
  const expectedNewHash = createHash("sha256")
    .update(
      JSON.stringify([
        4,
        prepared.requirements,
        {
          ...preChangeStockOptions,
          policy: {
            ...preChangeStockOptions.policy,
            network: {
              ...preChangeStockOptions.policy.network,
              egressMode: "public-https-443",
            },
          },
        },
        dns,
        gatewayRouting,
      ]),
    )
    .digest("hex");
  assert.notEqual(expectedPreChangeHash, expectedNewHash);

  function stockHarness(options = preChangeStockOptions) {
    const driver = new StrandsBoxSandboxDriver(options, {
      id: prepared.revision.sandboxDriverId ?? "strands",
      authentication: { mode: "inCluster" },
      dns,
      routing: gatewayRouting,
    });
    const ref = driver.harnessResource({
      namespace: prepared.namespace,
      revision: prepared.revision,
    });
    const resources = new Map<string, Resource>(
      [...stockSecrets.entries()].map(([k, v]) => [k, structuredClone(v)]),
    );
    const creates: string[] = [];
    const patches: Resource[] = [];
    const key = ({ kind, metadata }: Resource) => `${kind}/${metadata.name}`;
    const notFound = () => Object.assign(new Error("not found"), { statusCode: 404 });
    const response = (resource: Resource) => {
      const copy = structuredClone(resource);
      if (resource.kind === "NetworkPolicy" || resource.kind === "ConfigMap") {
        return ObjectSerializer.deserialize(copy, `V1${resource.kind}`);
      }
      return copy;
    };
    const client = {
      async read(reference: Resource) {
        const resource = resources.get(key(reference));
        if (!resource) {
          throw notFound();
        }
        return response(resource);
      },
      async create(resource: Resource) {
        const id = key(resource);
        creates.push(id);
        const stored: Resource =
          resource.kind === "NetworkPolicy"
            ? JSON.parse(JSON.stringify(ObjectSerializer.serialize(resource, "V1NetworkPolicy")))
            : structuredClone(resource);
        stored.metadata.uid = `uid-${id}`;
        stored.metadata.resourceVersion = "1";
        resources.set(id, stored);
        return response(stored);
      },
      async patch(
        patch: Resource,
        _pretty: string | undefined,
        _dryRun: string | undefined,
        _manager: string | undefined,
        _force: boolean | undefined,
        strategy: PatchStrategy,
      ) {
        patches.push(structuredClone(patch));
        assert.equal(strategy, PatchStrategy.MergePatch);
        const current = resources.get(key(patch));
        assert.ok(current);
        if (patch.metadata.annotations) {
          current.metadata.annotations = {
            ...current.metadata.annotations,
            ...patch.metadata.annotations,
          };
        }
        current.spec = { ...current.spec, ...patch.spec };
        current.metadata.resourceVersion = "2";
        return ObjectSerializer.deserialize(structuredClone(current), "V1NetworkPolicy");
      },
    };
    Object.setPrototypeOf(client, KubernetesObjectApi.prototype);
    const context: Context = {
      ...prepared,
      kubernetes: client,
      signal: new AbortController().signal,
    };
    return {
      ref,
      resources,
      creates,
      patches,
      configMap: `ConfigMap/${ref.resourceName}`,
      deployment: `Deployment/${ref.resourceName}`,
      policy: `NetworkPolicy/${ref.resourceName}`,
      service: `Service/${ref.resourceName}`,
      statusService: `Service/${ref.resourceName}-status`,
      provision: () => driver.provisionHarness(context),
    };
  }

  // Use the current Source binding and simulate the earlier pinned policy and hash.
  const baseline = stockHarness();
  await baseline.provision();
  const makePreChangeResources = () => {
    const preChange = new Map<string, Resource>();
    for (const [id, resource] of baseline.resources.entries()) {
      const clone = structuredClone(resource);
      if (clone.metadata.annotations?.["openclaw.dev/strands-box-input-sha256"]) {
        clone.metadata.annotations["openclaw.dev/strands-box-input-sha256"] = expectedPreChangeHash;
      }
      if (clone.kind === "NetworkPolicy" && clone.spec?.egress) {
        clone.spec.egress = [
          ...clone.spec.egress.filter(
            (rule) =>
              !Array.isArray((rule as { to?: unknown[] }).to) ||
              !(rule as { to: { ipBlock?: unknown }[] }).to.some(
                (peer) => peer.ipBlock !== undefined,
              ),
          ),
          {
            to: [{ ipBlock: { cidr: "198.51.100.42/32" } }],
            ports: [{ protocol: "TCP", port: 443 }],
          },
        ];
      }
      preChange.set(id, clone);
    }
    return preChange;
  };

  // 1) Interrupted stock deployment with pinned egress (ConfigMap + pinned NetworkPolicy exist before Deployment):
  const interrupted = stockHarness();
  const preChangeAll = makePreChangeResources();
  interrupted.resources.set(
    interrupted.configMap,
    structuredClone(preChangeAll.get(interrupted.configMap)!),
  );
  interrupted.resources.set(
    interrupted.policy,
    structuredClone(preChangeAll.get(interrupted.policy)!),
  );
  assert.deepEqual(await interrupted.provision(), interrupted.ref);
  assert.equal(interrupted.patches.length, 1);
  // All resources of the resumed pre-change revision share expectedPreChangeHash (matching immutable ConfigMap
  // for maintainStagedHarness), while NetworkPolicy egress is cut over to public-https-443.
  assert.equal(
    interrupted.resources.get(interrupted.policy)?.metadata.annotations?.[
      "openclaw.dev/strands-box-input-sha256"
    ],
    expectedPreChangeHash,
  );
  assert.equal(
    interrupted.resources.get(interrupted.deployment)?.metadata.annotations?.[
      "openclaw.dev/strands-box-input-sha256"
    ],
    expectedPreChangeHash,
  );
  const interruptedIpRules = interrupted.resources
    .get(interrupted.policy)!
    .spec!.egress!.filter(
      (rule) =>
        Array.isArray((rule as { to?: unknown[] }).to) &&
        (rule as { to: { ipBlock?: unknown }[] }).to.some((peer) => peer.ipBlock !== undefined),
    );
  assert.deepEqual(interruptedIpRules, [
    {
      to: [
        { ipBlock: { cidr: "0.0.0.0/0", except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT] } },
      ],
      ports: [{ protocol: "TCP", port: 443 }],
    },
    {
      to: [{ ipBlock: { cidr: "::/0", except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT] } }],
      ports: [{ protocol: "TCP", port: 443 }],
    },
  ]);

  // 2) Retained/completed stock deployment with pinned egress (Deployment + Services + pinned NetworkPolicy):
  const retained = stockHarness();
  for (const [id, resource] of makePreChangeResources().entries()) {
    retained.resources.set(id, resource);
  }
  assert.deepEqual(await retained.provision(), retained.ref);
  assert.equal(retained.creates.length, 0);
  assert.equal(retained.patches.length, 1);
  assert.equal(
    retained.resources.get(retained.policy)?.metadata.annotations?.[
      "openclaw.dev/strands-box-input-sha256"
    ],
    expectedPreChangeHash,
  );
  // Subsequent reconcile after cutover is a clean no-op.
  await retained.provision();
  assert.equal(retained.patches.length, 1);

  // 3) Tampered pre-change stock NetworkPolicy (/16 range even with expectedPreChangeHash) fails closed:
  const tamperedPreChange = stockHarness();
  for (const [id, resource] of makePreChangeResources().entries()) {
    tamperedPreChange.resources.set(id, resource);
  }
  const badPrePolicy = tamperedPreChange.resources.get(tamperedPreChange.policy)!;
  badPrePolicy.spec!.egress = [
    ...badPrePolicy.spec!.egress!.filter(
      (rule) =>
        !Array.isArray((rule as { to?: unknown[] }).to) ||
        !(rule as { to: { ipBlock?: unknown }[] }).to.some((peer) => peer.ipBlock !== undefined),
    ),
    { to: [{ ipBlock: { cidr: "198.51.0.0/16" } }], ports: [{ protocol: "TCP", port: 443 }] },
  ];
  await assert.rejects(tamperedPreChange.provision(), /public-https-443 egress rules differ/);

  // 4) Fresh stock deployment (carrying expectedNewHash) refuses /32 pinned rules:
  assert.equal(
    baseline.resources.get(baseline.policy)?.metadata.annotations?.[
      "openclaw.dev/strands-box-input-sha256"
    ],
    expectedNewHash,
  );
  const freshTampered = structuredClone(baseline.resources.get(baseline.policy)!);
  freshTampered.spec!.egress = [
    ...freshTampered.spec!.egress!.filter(
      (rule) =>
        !Array.isArray((rule as { to?: unknown[] }).to) ||
        !(rule as { to: { ipBlock?: unknown }[] }).to.some((peer) => peer.ipBlock !== undefined),
    ),
    { to: [{ ipBlock: { cidr: "198.51.100.42/32" } }], ports: [{ protocol: "TCP", port: 443 }] },
  ];
  baseline.resources.set(baseline.policy, freshTampered);
  await assert.rejects(baseline.provision(), /public-https-443 egress rules differ/);
});
