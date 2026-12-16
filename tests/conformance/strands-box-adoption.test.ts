import assert from "node:assert/strict";
import test from "node:test";
import { derivePublicOnlyAdditions } from "../../packages/contracts/src/index.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { RUNTIME_WRAPPER_COMMAND } from "../../apps/controller/src/drivers/compute/kubernetes/runtime-entrypoints.ts";
import {
  StrandsBoxSandboxDriver,
  type StrandsBoxOptions,
} from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import type { KubernetesObject } from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { tlsPinnedWorkspaceSetupCode } from "../fixtures/kubernetes-provider-endpoint.mjs";
import { createStrandsBoxKubernetesStore } from "../fixtures/strands-box-kubernetes-store.ts";
import { boxCluster, boxEndpointFixture, selection } from "../fixtures/strands-box.ts";
import {
  apiKeyAuth,
  gatewayRouting,
  routedRevision,
  tenant,
} from "../helpers/kubernetes-routed-scenarios.mjs";

type Egress = {
  to?: readonly { ipBlock?: { cidr: string; except?: string[] }; podSelector?: unknown }[];
  ports?: readonly { protocol: string; port: number; endPort?: number }[];
};

type Resource = KubernetesObject & {
  metadata: NonNullable<KubernetesObject["metadata"]>;
  spec?: { ingress?: unknown[]; egress?: Egress[]; publishNotReadyAddresses?: boolean };
  data?: Record<string, string>;
  binaryData?: Record<string, string>;
  immutable?: boolean;
};

type Context = Parameters<StrandsBoxSandboxDriver["provisionHarness"]>[0];
type Routing = ConstructorParameters<typeof StrandsBoxSandboxDriver>[1]["routing"];

function receiver(...endpoints: { host: string; ports: number[] }[]): StrandsBoxOptions {
  return { ...selection(), policy: { networkPolicies: [{ name: "reports", endpoints }] } };
}

const literal = { host: "10.57.0.2", ports: [31443] };
// This reserved name has no private answers. A pin left by a previous resolution must disappear.
const named = { host: "reports.invalid", ports: [31443] };

function harness(
  prepared?: Context,
  routing: Routing = gatewayRouting,
  options: StrandsBoxOptions = receiver(literal),
  excludedCidrs: readonly string[] = boxCluster.excludedCidrs,
) {
  const driver = new StrandsBoxSandboxDriver(options, {
    id: prepared?.revision.sandboxDriverId ?? "strands",
    ...boxCluster,
    excludedCidrs,
    routing,
  });
  const revision =
    prepared?.revision ??
    routedRevision(
      { id: "kubernetes", implementation: "kubernetes" },
      { sandboxDriverId: driver.id, sandboxPolicy: driver.admitNetworkPolicy([], 1) },
    );
  const namespace =
    prepared?.namespace ?? ({ ...tenant, name: "execution", status: "ready" } as const);
  const ref = driver.harnessResource({ namespace, revision });
  const {
    client,
    resources,
    creates,
    patches,
    hooks: effects,
    key,
  } = createStrandsBoxKubernetesStore<Resource>({
    uid: "key",
    onDuplicateCreate: "assert",
    patchMode: "merge-in-place",
  });
  const transport: Resource = {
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
    driver,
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

function endpoint(cidr: string, port = 31443) {
  return { to: [{ ipBlock: { cidr } }], ports: [{ protocol: "TCP", port }] };
}

test("Strands Box adopts wire policy and refreshes only stale endpoint addresses", async () => {
  // A name with no matching address must not be able to borrow a literal's
  // pin on the same port if it changes its DNS answer before the next refresh.
  const conflict = harness(undefined, gatewayRouting, receiver(literal, named));
  await assert.rejects(conflict.provision(), {
    code: "SANDBOX_HARNESS_UNSUPPORTED",
    message: /different private DNS answers on overlapping ports/u,
  });
  assert.deepEqual(conflict.creates, []);

  const f = harness(undefined, gatewayRouting, receiver({ ...literal, ports: [31444] }, named));
  assert.deepEqual(await f.provision(), f.ref);
  const policy = f.resources.get(f.policy);
  assert.ok(policy?.spec?.egress);
  const staticEgress = structuredClone(policy.spec.egress);
  assert.deepEqual(
    staticEgress.find((rule) => rule.to?.[0]?.ipBlock?.cidr === "10.57.0.2/32"),
    endpoint("10.57.0.2/32", 31444),
  );
  assert.deepEqual(await f.provision(), f.ref);
  assert.equal(f.patches.length, 0);

  policy.spec.egress.push(endpoint("10.57.0.3/32"));
  const ingress = structuredClone(policy.spec.ingress);
  f.resources.delete("Secret/transport");
  assert.deepEqual(await f.provision(), f.ref);
  assert.equal(f.patches.length, 1);
  assert.deepEqual(f.patches[0]?.spec, { egress: staticEgress });
  assert.deepEqual(policy.spec.ingress, ingress);
});

for (const direction of ["ingress", "egress"] as const) {
  test(`Strands Box refuses an allow-all ${direction} rule without patching`, async () => {
    const f = harness();
    await f.provision();
    const spec = f.resources.get(f.policy)?.spec;
    assert.ok(spec?.egress && spec.ingress);
    spec[direction]!.push({});
    await assert.rejects(f.provision(), /NetworkPolicy/);
    assert.deepEqual(f.patches, []);
  });
}

for (const [description, rule] of [
  ["a CIDR range", endpoint("10.57.0.0/24")],
  ["a cluster address", endpoint("10.42.0.2/32")],
  ["a link-local address", endpoint("169.254.0.2/32")],
  [
    "an additional peer",
    { ...endpoint("10.57.0.3/32"), to: [...endpoint("10.57.0.3/32").to, { podSelector: {} }] },
  ],
  [
    "a port range",
    { ...endpoint("10.57.0.3/32"), ports: [{ protocol: "TCP", port: 31443, endPort: 31444 }] },
  ],
] as const) {
  test(`Strands Box refuses a previous endpoint rule with ${description}`, async () => {
    const f = harness(undefined, gatewayRouting, receiver(named));
    await f.provision();
    const spec = f.resources.get(f.policy)?.spec;
    assert.ok(spec?.egress);
    spec.egress.push(structuredClone(rule));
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
  const f = harness(undefined, gatewayRouting, receiver(named));
  await f.provision();
  const policy = f.resources.get(f.policy);
  assert.ok(policy?.spec?.egress);
  policy.spec.egress.push(endpoint("10.57.0.3/32"));
  f.effects.afterPatch = (current) => {
    current.spec!.ingress!.push({});
  };

  await assert.rejects(f.provision(), /NetworkPolicy/);
  assert.equal(f.patches.length, 1);
  assert.deepEqual(policy.spec.ingress?.at(-1), {});
});

test("Strands Box endpoint refresh does not overwrite a newer policy version", async () => {
  const f = harness(undefined, gatewayRouting, receiver(named));
  await f.provision();
  const policy = f.resources.get(f.policy);
  assert.ok(policy?.spec?.egress);
  const stale = endpoint("10.57.0.3/32");
  policy.spec.egress.push(stale);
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
  const box = new StrandsBoxSandboxDriver(receiver(literal), {
    ...boxCluster,
    id: "strands",
    routing,
  });
  const fixture = boxEndpointFixture(box, {
    servicePrincipalCredentials: { mode: "disabled" },
    gatewayRouting: routing,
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

test("Strands Box refuses legacy network settings and protected destinations before provisioning", () => {
  const options = receiver(literal);
  // Do not silently discard settings from a previous controller, even next to valid rules.
  for (const egressMode of ["public-https-443", "pinned-endpoints"]) {
    const policy = { ...options.policy, network: { endpoints: [literal], egressMode } };
    assert.throws(() => harness(undefined, gatewayRouting, { ...options, policy }), {
      name: "ConfigurationValidationError",
    });
  }
  for (const host of ["127.0.0.2", "169.254.169.254", "10.42.0.2", "10.43.0.5"]) {
    assert.throws(
      () => harness(undefined, gatewayRouting, receiver({ host, ports: [8080] })),
      /Configuration validation failed|Unsupported Strands Box destination/,
    );
  }
});

test("Strands Box restricts wildcard egress by port and refuses changed exclusions or extra pins", async () => {
  const wildcard = { host: "*.reports.invalid", ports: [8080, 8443] };
  const f = harness(undefined, gatewayRouting, receiver(literal, wildcard));
  await f.provision();
  const policy = f.resources.get(f.policy);
  assert.ok(policy?.spec?.egress);
  const rules = policy.spec.egress.filter((rule) => rule.to?.[0]?.ipBlock);
  // The literal grants one address on its port. Wildcards open only their ports to public ranges.
  assert.equal(rules.length, 5);
  assert.deepEqual(
    rules.find((rule) => rule.to?.[0]?.ipBlock?.cidr === "10.57.0.2/32"),
    endpoint("10.57.0.2/32"),
  );
  for (const [cidr, exclusions] of [
    ["0.0.0.0/0", ["10.0.0.0/8", "127.0.0.0/8", "169.254.0.0/16", ...boxCluster.excludedCidrs]],
    ["::/0", ["::1/128", "fc00::/7", "fe80::/10"]],
  ] as const) {
    const publicRules = rules.filter((rule) => rule.to?.[0]?.ipBlock?.cidr === cidr);
    assert.deepEqual(
      publicRules.flatMap((rule) => rule.ports),
      [
        { protocol: "TCP", port: 8080 },
        { protocol: "TCP", port: 8443 },
      ],
    );
    for (const rule of publicRules) {
      for (const exclusion of exclusions) {
        assert.ok(rule.to?.[0]?.ipBlock?.except?.includes(exclusion), exclusion);
      }
    }
  }
  await f.provision();
  assert.deepEqual(f.patches, []);

  // An exact addition authorized only by a wildcard can share a private
  // literal's port, but it cannot create or refresh a private pin of its own.
  const base = harness();
  const grant = {
    id: "reports",
    binary: "/**",
    host: named.host,
    ports: [{ from: 31443, to: 31443 }],
  };
  const publicOnlyAdditions = derivePublicOnlyAdditions([grant], [{ ...grant, host: "*.invalid" }]);
  assert.ok(publicOnlyAdditions);
  const sandboxPolicy = base.driver.admitNetworkPolicy([grant], 2, undefined, {
    publicOnlyAdditions,
  });
  const delegated = harness({
    ...base.context,
    revision: { ...base.context.revision, sandboxPolicy },
  });
  await delegated.provision();
  const delegatedPolicy = delegated.resources.get(delegated.policy);
  assert.ok(delegatedPolicy?.spec?.egress);
  assert.deepEqual(
    delegatedPolicy.spec.egress.filter((rule) => rule.to?.[0]?.ipBlock?.cidr.endsWith("/32")),
    [endpoint("10.57.0.2/32")],
  );
  delegatedPolicy.spec.egress.push(endpoint("10.57.0.3/32"));
  await assert.rejects(delegated.provision(), /endpoint rule/);
  assert.deepEqual(delegated.patches, []);

  // Only exact DNS grants can leave private pins eligible for refresh.
  policy.spec.egress.push({
    to: [{ ipBlock: { cidr: "10.57.0.3/32" } }],
    ports: [{ protocol: "TCP", port: 8080 }],
  });
  await assert.rejects(f.provision(), /NetworkPolicy/);
  policy.spec.egress.pop();
  const ipv4 = rules.find((rule) => rule.to?.[0]?.ipBlock?.cidr === "0.0.0.0/0");
  assert.ok(ipv4);
  ipv4.to![0]!.ipBlock!.except = ["10.0.0.0/8"];
  await assert.rejects(f.provision(), /NetworkPolicy/);
  assert.deepEqual(f.patches, []);
});

test("Strands Box resumes an interrupted receiver only with the original network inputs", async () => {
  const f = harness();
  f.effects.beforeCreate = (resource) => {
    if (resource.kind === "Deployment") {
      throw new Error("simulated interruption before Deployment create");
    }
  };
  await assert.rejects(f.provision(), /simulated interruption/);
  assert.ok(f.resources.has(f.configMap) && f.resources.has(f.policy));
  assert.ok(!f.resources.has(f.deployment));

  // The replacement Worker has broader defaults. Resume against the saved
  // literal only, including after the interrupted Deployment has been created.
  const broader = receiver(literal, named);
  // Reordering the same exclusions cannot change the Pod or policy identity.
  const changed = harness(
    f.context,
    gatewayRouting,
    broader,
    [...boxCluster.excludedCidrs].reverse(),
  );
  for (const [id, resource] of f.resources) {
    changed.resources.set(id, structuredClone(resource));
  }
  assert.deepEqual(await changed.provision(), changed.ref);
  assert.deepEqual(await changed.provision(), changed.ref);
  assert.deepEqual(changed.creates, [changed.deployment]);
  assert.deepEqual(changed.patches, []);
  assert.deepEqual(changed.resources.get(changed.policy), f.resources.get(f.policy));
  assert.doesNotMatch(
    changed.resources.get(changed.configMap)!.data!["policy.dw"]!,
    /reports\.invalid/u,
  );

  // A Worker cannot recover a revision without a snapshot by applying its own defaults.
  const { sandboxPolicy: _omitted, ...revision } = f.context.revision;
  const missing = harness({ ...f.context, revision }, gatewayRouting, broader);
  await assert.rejects(missing.provision(), { code: "SANDBOX_HARNESS_UNSUPPORTED" });
  assert.deepEqual(missing.creates, []);
  assert.deepEqual(missing.patches, []);

  changed.resources.get(changed.deployment)!.metadata.annotations![
    "openclaw.dev/strands-box-input-sha256"
  ] = "0".repeat(64);
  await assert.rejects(changed.provision(), /is not adoptable/);
});

test("Strands Box refuses changed cluster exclusions on interrupted and retained stock workloads", async () => {
  const options = selection(kubernetesNamespaceName(tenant.id));
  const box = new StrandsBoxSandboxDriver(options, { ...boxCluster, id: "strands" });
  const fixture = boxEndpointFixture(box, {
    servicePrincipalCredentials: { mode: "disabled" },
    revisionOverrides: {
      harnessAuth: { ...apiKeyAuth, startup: { delivery: "interceptor", loginMode: "api_key" } },
    },
    gatewayRouting,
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

  const baseline = harness(prepared, gatewayRouting, options);
  for (const [id, secret] of stockSecrets) {
    baseline.resources.set(id, secret);
  }
  assert.deepEqual(await baseline.provision(), baseline.ref);
  assert.deepEqual(await baseline.provision(), baseline.ref);
  assert.deepEqual(baseline.patches, []);

  // A different cluster inventory changes the workload policy even with identical Agent settings.
  for (const interrupted of [true, false]) {
    const replacement = harness(prepared, gatewayRouting, options, [
      "10.42.0.0/16",
      "10.43.0.0/16",
    ]);
    for (const [id, resource] of baseline.resources) {
      if (!interrupted || id !== baseline.deployment) {
        replacement.resources.set(id, structuredClone(resource));
      }
    }
    await assert.rejects(replacement.provision(), /is not adoptable/);
    assert.deepEqual(replacement.creates, []);
    assert.deepEqual(replacement.patches, []);
  }

  // Even with the right input identity, a broad replacement for the model route must fail.
  const policy = baseline.resources.get(baseline.policy);
  assert.ok(policy?.spec?.egress);
  policy.spec.egress.push({
    to: [{ ipBlock: { cidr: "10.57.0.0/16" } }],
    ports: [{ protocol: "TCP", port: 443 }],
  });
  await assert.rejects(baseline.provision(), /NetworkPolicy/);
  assert.deepEqual(baseline.patches, []);
});
