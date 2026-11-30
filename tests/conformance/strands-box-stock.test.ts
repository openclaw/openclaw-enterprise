import assert from "node:assert/strict";
import { admitRepositoryNetworkPolicy } from "../../packages/contracts/src/repository-network-policy.ts";
import test from "node:test";
import type {
  V1ConfigMap,
  V1Deployment,
  V1NetworkPolicy,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import {
  strandsBoxEndpointEgress,
  strandsBoxGatewayEgress,
  strandsBoxResources,
  strandsBoxStaticNetworkPolicy,
} from "../../apps/controller/src/drivers/sandbox/strands-box-resources.ts";
import {
  StrandsBoxSandboxDriver,
  validateConfiguration,
  type StrandsBoxOptions,
} from "../../apps/controller/src/drivers/sandbox/strands-box.ts";
import type { OpenClawConfigurationDocument } from "../../packages/contracts/src/index.ts";
import { agentRuntimeConfiguration } from "../../packages/occ/src/agent-harness-topology.ts";
import { providerEndpointFixture } from "../fixtures/kubernetes-provider-endpoint.mjs";
import { routedGatewayConfiguration } from "../helpers/kubernetes-routed-scenarios.mjs";

type Context = Parameters<typeof strandsBoxResources>[0];
type Routing = Parameters<typeof strandsBoxStaticNetworkPolicy>[4];

async function preparedHarness(
  configuration?: OpenClawConfigurationDocument,
  configureWith?: StrandsBoxSandboxDriver,
): Promise<{ context: Context; routing: Routing }> {
  // Capture the real Compute-generated launch description, including the
  // distinct model and transport keys in one revision-owned Secret.
  const routing: Routing = {
    hostname: "agents.example.internal",
    gatewayName: "oce-agent-gateways",
    gatewayNamespace: "openclaw-system",
    envoyNamespace: "envoy-gateway-system",
  };
  const fixture = providerEndpointFixture({
    servicePrincipalCredentials: { mode: "disabled" },
    gatewayRouting: routing,
    ...(configuration !== undefined && { revisionOverrides: { configuration } }),
  });
  if (configuration !== undefined && configureWith !== undefined) {
    Object.assign(fixture.revision, {
      configuration: agentRuntimeConfiguration(
        configuration,
        fixture.revision.harness,
        fixture.driver,
        configureWith,
        "info",
      ),
    });
  }
  Object.assign(fixture.sandbox, { implementation: "strands-box" });
  Object.assign(fixture.revision.compute, {
    admission: fixture.driver.admitRevision(fixture.revision),
  });
  await fixture.prepare();
  fixture.setGatewayServing();
  fixture.setSetupAvailable(true);
  fixture.observePods([fixture.pod("ready")]);
  assert.equal((await fixture.prepare()).ready, true);
  return { context: fixture.provisions[0]!, routing };
}

function selection(namespace?: string): StrandsBoxOptions {
  return {
    kubernetes: {
      ...(namespace !== undefined && { stockLauncher: { namespace } }),
      seccompProfile: "oce-strands-box-v0.3.1.json",
      nodeSelector: { "kubernetes.io/arch": "arm64" },
      controlPlanePeer: { namespace: "control-plane", podLabels: { app: "worker" } },
    },
    policy: { network: { endpoints: [{ host: "api.openai.com", ports: [443] }] } },
  };
}

const gateway = {
  host: "gateway.oce.svc",
  port: 18789,
};

function render(context: Context, routing: Routing, options = selection(context.namespace.name)) {
  const dns = { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } };
  const staticPolicy = strandsBoxStaticNetworkPolicy(context, options, {}, dns, routing);
  const resources = strandsBoxResources(
    context,
    options,
    "box",
    {},
    "a".repeat(64),
    "b".repeat(64),
    { ...gateway, egress: strandsBoxGatewayEgress(routing) },
    staticPolicy,
    [strandsBoxEndpointEgress({ cidr: "192.0.2.7/32", port: 443 })],
  );
  const pod = (resources.find(({ kind }) => kind === "Deployment") as V1Deployment).spec!.template
    .spec!;
  const data = (resources.find(({ kind }) => kind === "ConfigMap") as V1ConfigMap).data!;
  const network = (resources.find(({ kind }) => kind === "NetworkPolicy") as V1NetworkPolicy).spec!;
  return { pod, data, network, staticPolicy, workload: JSON.parse(data["workload.json"]!) };
}

test("only the stock supervisor receives the API key and unmasked procfs", async () => {
  const { context, routing } = await preparedHarness();
  const key = context.requirements.environment.find(({ name }) => name === "OPENAI_API_KEY");
  assert.ok(key && "valueFrom" in key);
  const { pod, data, network, staticPolicy, workload } = render(context, routing);
  const box = pod.containers.find(({ name }) => name === "box-workload")!;
  assert.deepEqual(box.env, [{ name: "OCE_STRANDS_OPENAI_KEY", valueFrom: key.valueFrom }]);
  assert.equal(box.securityContext?.procMount, "Unmasked");
  assert.deepEqual(box.securityContext?.appArmorProfile, {
    type: "Localhost",
    localhostProfile: "oce-strands-box-v0.3.1",
  });
  assert.deepEqual(box.securityContext?.seccompProfile, {
    type: "Localhost",
    localhostProfile: "oce-strands-box-v0.3.1.json",
  });
  assert.equal(pod.runtimeClassName, "oce-strands-box");
  assert.equal(pod.hostUsers, false);
  assert.equal(pod.shareProcessNamespace, false);
  for (const sibling of [...pod.initContainers!, ...pod.containers.filter((c) => c !== box)]) {
    assert.equal(sibling.securityContext?.procMount, undefined);
    assert.ok(!sibling.env?.some((e) => e.valueFrom?.secretKeyRef));
  }
  const reference = key.valueFrom.secretKeyRef;
  assert.ok(
    !pod.volumes!.some(
      ({ secret }) =>
        secret?.secretName === reference.name &&
        (!secret.items || secret.items.some(({ key }) => key === reference.key)),
    ),
  );
  // Enrollment retains Pod egress. The contained process cannot ask its
  // supervisor to open a raw channel to the Gateway.
  const enrollment = network.egress![0]!;
  assert.deepEqual(enrollment, staticPolicy.egress[0]);
  assert.equal(
    enrollment.to?.[0]?.podSelector?.matchLabels?.["gateway.envoyproxy.io/owning-gateway-name"],
    routing.gatewayName,
  );
  assert.equal(workload.gateway, undefined);
  assert.equal(workload.stockTransport, true);

  // Initial creation precedes pinning. A directory projection lets the
  // trusted listener observe the winning certificate without a Pod restart.
  assert.deepEqual(pod.volumes!.find((v) => v.name === "listener-receipt")?.configMap, {
    name: "box-listener",
    optional: true,
    items: [{ key: "certificate", path: "certificate" }],
  });
  const mounts = [...pod.initContainers!, ...pod.containers].flatMap((c) =>
    (c.volumeMounts ?? []).filter((m) => m.name === "listener-receipt").map((m) => [c.name, m]),
  );
  assert.deepEqual(mounts, [
    ["agent", { name: "listener-receipt", mountPath: "/run/strands-receipt", readOnly: true }],
  ]);

  assert.deepEqual(workload.secretEnvironment, {});
  assert.doesNotMatch(data["workload.json"]!, /OPENAI_API_KEY|OCE_STRANDS_OPENAI_KEY/u);
  assert.doesNotMatch(data["box.toml"]!, /backends|container-agent|strands-stock|strands-secrets/u);
  assert.match(
    data["box.toml"]!,
    /destinations = \["api\.openai\.com:443\/v1\/responses"\]\nsecret\.ref = "env:\/\/OPENAI_API_KEY"\nsecret\.inject = "phantom"/u,
  );
  const requests = data["policy.dw"]!.split("@id").filter((rule) => rule.includes("http:request"));
  assert.equal(requests.length, 1);
  assert.match(
    requests[0]!,
    /context\.input\.host == "api\.openai\.com" && context\.input\.port == 443 && context\.input\.intercepted && context\.input\.method == "POST" && context\.input\.path == "\/v1\/responses" \};/u,
  );

  const receiver = render(context, routing, selection());
  assert.deepEqual(receiver.workload.gateway, { ...gateway, egress: receiver.network.egress![0] });
  assert.equal(receiver.pod.runtimeClassName, undefined);
  assert.ok(receiver.pod.containers.every((c) => !c.securityContext?.procMount));
  assert.match(receiver.data["box.toml"]!, /container-agent = true/u);
  assert.match(receiver.workload.secretEnvironment.OPENAI_API_KEY, /^\/run\/strands-secrets\//u);
});

test("stock configuration rejects overlapping destinations and foreign profiles", () => {
  const options = selection("oce-tenant");
  assert.deepEqual(validateConfiguration(options), []);
  const endpoint = options.policy.network.endpoints[0]!;
  for (const endpoints of [
    [],
    [endpoint, endpoint],
    [endpoint, { host: "github.com", ports: [443] }],
    [{ host: "*.openai.com", ports: [443] }],
    [{ ...endpoint, ports: [443, 80] }],
  ]) {
    assert.ok(validateConfiguration({ ...options, policy: { network: { endpoints } } }).length);
  }
  assert.ok(
    validateConfiguration({
      ...options,
      kubernetes: { ...options.kubernetes, seccompProfile: "other.json" },
    }).length,
  );
  for (const namespace of ["", "*", "control-plane"]) {
    assert.ok(validateConfiguration(selection(namespace)).length);
  }
});

test("stock rendering refuses credential aliases, extra authorities and another tenant", async () => {
  const { context, routing } = await preparedHarness();
  const { environment, files } = context.requirements;
  const model = environment.find((item) => item.name === "OPENAI_API_KEY");
  assert.ok(model && "valueFrom" in model);
  const unsupported = { code: "SANDBOX_HARNESS_UNSUPPORTED" };
  const withRequirements = (overrides: Partial<Context["requirements"]>) =>
    render({ ...context, requirements: { ...context.requirements, ...overrides } }, routing);
  const withoutKey = environment.filter((item) => item !== model);
  for (const replacement of [
    withoutKey,
    [...withoutKey, { name: model.name, value: "literal" }],
    ...[{ name: "foreign" }, { key: "other" }].map((changes) => [
      ...withoutKey,
      {
        name: model.name,
        valueFrom: { secretKeyRef: { ...model.valueFrom.secretKeyRef, ...changes } },
      },
    ]),
    [...environment, model],
    [...environment, { name: "CUSTOM_KEY", valueFrom: model.valueFrom }],
    ...["APP_SERVER_TOKEN", "OPENCLAW_NODE_SETUP_CODE"].map((alias) =>
      environment.map((item) => (item.name === alias ? { ...model, name: alias } : item)),
    ),
  ]) {
    assert.throws(() => withRequirements({ environment: replacement }), unsupported);
  }
  assert.throws(
    () =>
      withRequirements({
        workspaceSetup: { id: "test", secretKeyRef: model.valueFrom.secretKeyRef },
      }),
    unsupported,
  );
  assert.throws(() => withRequirements({ loginMode: "codex_pat" }), unsupported);
  assert.throws(
    () => withRequirements({ files: files.map((file) => ({ ...file, content: "different" })) }),
    unsupported,
  );
  assert.throws(() => withRequirements({ files: [files[0]!, files[0]!] }), unsupported);
  assert.throws(() => render(context, routing, selection("another-tenant")), unsupported);
  const repositoryCredentials = {
    authorization: "credential_source" as const,
    driver: { id: "github", implementation: "github" },
    bindings: [
      {
        repositoryRef: "example/repo",
        backendId: "github",
        profile: "read",
        grant: { providerInstanceId: "github", repositoryId: "repo", grantId: "grant" },
      },
    ],
  };
  assert.throws(
    () => render({ ...context, revision: { ...context.revision, repositoryCredentials } }, routing),
    unsupported,
  );
  const grant = [{ repository: "example/repo", access: "read" }];
  const sandboxPolicy = {
    driverId: "sandbox-provider",
    implementation: "strands-box",
    version: 1,
    defaults: {},
    additions: [],
    repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grant, grant)!,
  };
  assert.throws(
    () => render({ ...context, revision: { ...context.revision, sandboxPolicy } }, routing),
    unsupported,
  );
});

test("custom Dedicated Codex configurations render cleanly in stock and receiver modes", async () => {
  const routing: Routing = {
    hostname: "agents.example.internal",
    gatewayName: "oce-agent-gateways",
    gatewayNamespace: "openclaw-system",
    envoyNamespace: "envoy-gateway-system",
  };
  const driver = new StrandsBoxSandboxDriver(selection("oce-tenant"), {
    id: "strands",
    authentication: { mode: "inCluster" },
    dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
    routing,
  });
  const baseGateway = { ...routedGatewayConfiguration(), controlUi: { enabled: false } };
  const cases: readonly [string, OpenClawConfigurationDocument, string | undefined][] = [
    [
      "codex model without plugin block",
      {
        agents: {
          defaults: {
            model: "codex/gpt-5.1",
            models: { "codex/gpt-5.1": { agentRuntime: { id: "codex" } } },
          },
        },
        gateway: baseGateway,
      },
      undefined,
    ],
    [
      "openai model with custom appServer and approvalPolicy",
      {
        agents: {
          defaults: {
            model: "openai/gpt-5.1",
            models: { "openai/gpt-5.1": { agentRuntime: { id: "codex" } } },
          },
        },
        gateway: baseGateway,
        plugins: {
          entries: {
            codex: {
              enabled: true,
              config: {
                appServer: {
                  transport: "websocket",
                  url: "wss://other.example.test",
                  authToken: "${APP_SERVER_URL}",
                  headers: { Host: "other.example.test" },
                  approvalPolicy: "on-request",
                },
              },
            },
          },
        },
      },
      'approval_policy = "on-request"',
    ],
  ];

  for (const [, raw, expectedApprovalLine] of cases) {
    const { context, routing: preparedRouting } = await preparedHarness(raw, driver);
    const configToml = context.requirements.files.find((file) => file.name === "config.toml");
    assert.ok(configToml);
    if (expectedApprovalLine === undefined) {
      assert.doesNotMatch(configToml.content, /approval_policy/u);
    } else {
      assert.match(configToml.content, new RegExp(expectedApprovalLine, "u"));
    }

    const stock = render(context, preparedRouting, selection(context.namespace.name));
    assert.equal(stock.workload.stockTransport, true);
    assert.match(stock.data["box.toml"]!, /secret\.inject = "phantom"/u);

    const receiver = render(context, preparedRouting, selection());
    assert.match(receiver.data["box.toml"]!, /container-agent = true/u);
  }
});
