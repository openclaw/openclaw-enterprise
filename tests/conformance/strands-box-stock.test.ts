import assert from "node:assert/strict";
import { admitRepositoryNetworkPolicy } from "../../packages/contracts/src/repository-network-policy.ts";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  validateConfiguration,
  type StrandsBoxOptions,
} from "../../apps/controller/src/drivers/sandbox/strands-box.ts";
import { providerEndpointFixture } from "../fixtures/kubernetes-provider-endpoint.mjs";

type Context = Parameters<typeof strandsBoxResources>[0];
type Routing = Parameters<typeof strandsBoxStaticNetworkPolicy>[4];

async function preparedHarness(): Promise<{ context: Context; routing: Routing }> {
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

function standaloneGitPolicy() {
  const grants = [
    { repository: "example/read", access: "read" },
    { repository: "example/write", access: "write" },
  ];
  const policy = {
    driverId: "sandbox-provider",
    implementation: "strands-box",
    version: 1,
    defaults: {},
    additions: [],
    repositoryNetworkPolicy: admitRepositoryNetworkPolicy(grants, grants)!,
  };
  return { grants, policy };
}

test("standalone stock Git renders only admitted repositories and refuses executable grants", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "box-render-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { grants, policy } = standaloneGitPolicy();
  const layout = {
    name: "git-agent",
    command: ["/opt/agent/entrypoint"],
    workspace: "/workspace",
    read: ["/workspace"],
    write: ["/workspace"],
    exec: ["/opt/agent/entrypoint", "/usr/bin/git"],
  };
  const files = ["policy", "ceiling", "layout"].map((name) => join(directory, name));
  async function renderFiles(input: unknown, ceiling: unknown, launch: unknown = layout) {
    await Promise.all(
      [input, ceiling, launch].map((value, i) => writeFile(files[i]!, JSON.stringify(value))),
    );
    return spawnSync(process.execPath, ["scripts/render-strands-box-git.ts", ...files], {
      encoding: "utf8",
      env: { ...process.env, OPENAI_API_KEY: "unused-fixture-value" },
      timeout: 15000,
    });
  }
  const delegation = (ceiling: unknown) => ({
    subject: "agent",
    repositoryNetworkPolicyCeiling: ceiling,
  });
  const accepted = await renderFiles(policy, delegation(grants));
  assert.equal(accepted.status, 0, accepted.stderr);
  const config = JSON.parse(accepted.stdout);
  const cedar: string = config["policy.dw"];
  assert.deepEqual(
    [
      ...cedar.matchAll(
        /context\.input\.method == "(GET|POST)" && context\.input\.path == "(\/[^"]+)"/gu,
      ),
    ].map(([, method, path]) => [method, path]),
    [
      ["GET", "/example/read.git/info/refs"],
      ["POST", "/example/read.git/git-upload-pack"],
      ["GET", "/example/write.git/info/refs"],
      ["POST", "/example/write.git/git-upload-pack"],
      ["POST", "/example/write.git/git-receive-pack"],
    ],
  );
  assert.match(
    cedar,
    /context\.input\.host == "github\.com" && context\.input\.port == 443 && context\.input\.intercepted/u,
  );
  const toml: string = config["box.toml"];
  assert.ok(toml.includes("[experimental-features]\nsecret-sources = true"));
  assert.ok(toml.includes("[egress.git]"));
  assert.ok(
    toml.includes(
      'secret.ref = "credsd://github"\nsecret.type = "token"\nsecret.env = "GITHUB_TOKEN"\nsecret.placement = "basic_auth"\nsecret.inject = "phantom"',
    ),
  );
  // Repository authority alone must never add a model endpoint or model secret.
  assert.doesNotMatch(
    accepted.stdout,
    /openai|responses|egress\.model|env:\/\/|unused-fixture-value/iu,
  );
  assert.doesNotMatch(toml, /api\.github\.com|read\.git\/git-receive-pack/u);
  for (const [input, ceiling] of [
    [policy, grants],
    [policy, { ...delegation(grants), subject: "binary" }],
    [policy, { ...delegation(grants), binary: "/usr/bin/git" }],
    [policy, delegation(grants.slice(0, 1))],
    [policy, delegation(grants.map((g) => ({ ...g, access: "read" })))],
    [
      {
        ...policy,
        additions: [
          {
            id: "one",
            binary: "/usr/bin/git",
            host: "github.com",
            ports: [{ from: 443, to: 443 }],
          },
        ],
      },
      delegation(grants),
    ],
    [
      {
        ...policy,
        repositoryNetworkPolicy: { ...policy.repositoryNetworkPolicy, identity: "stale" },
      },
      delegation(grants),
    ],
  ]) {
    const rejected = await renderFiles(input, ceiling);
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stdout, "");
    assert.match(rejected.stderr, /Cannot render stock Box Git files/u);
  }
  for (const change of [
    { state: "/workspace/private" },
    { policyFile: "/workspace/rules" },
    { workspace: "/run/strands-box" },
    { read: ["/run"] },
    { read: ["/var/run/strands-box"] },
    { read: ["/proc/self/root/etc/strands-box"] },
    { write: ["/"] },
    { write: ["/other"] },
    { exec: ["/etc/strands-box/entry"] },
    { command: ["/usr/bin/git", "sensitive-argument"] },
  ]) {
    const rejected = await renderFiles(policy, delegation(grants), { ...layout, ...change });
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stdout, "");
  }
  for (const change of [
    { repositoryNetworkPolicy: admitRepositoryNetworkPolicy([], []) },
    { defaults: { extra: true } },
    { version: 2 },
    { subject: "binary" },
    {
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(
        [{ ...grants[0], apiLimits: { issues: "write" } }],
        grants,
      )!,
    },
  ]) {
    const rejected = await renderFiles({ ...policy, ...change }, delegation(grants));
    assert.equal(rejected.status, 1, rejected.stderr);
    assert.equal(rejected.stdout, "");
  }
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

  // The installed stock launcher still refuses the exact policy the standalone CLI accepts.
  const original = context.revision;
  try {
    Object.assign(context, {
      revision: { ...original, sandboxPolicy: standaloneGitPolicy().policy },
    });
    assert.throws(() => withRequirements({}), unsupported);
  } finally {
    Object.assign(context, { revision: original });
  }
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
  // The transport fixture can describe both repositories. A saved executable
  // grant and a repository binding still must not become whole-Agent authority.
  const both = [
    { repository: "owner/contributor", access: "write" },
    { repository: "owner/read", access: "read" },
  ];
  const revision = {
    ...context.revision,
    repositoryCredentials: {
      ...repositoryCredentials,
      bindings: both.map(({ repository }) => ({
        repositoryRef: repository,
        backendId: "github",
        profile: "github-repository",
        grant: {
          providerInstanceId: "github",
          repositoryId: repository,
          grantId: `grant-${repository}`,
        },
      })),
    },
    sandboxPolicy: {
      ...sandboxPolicy,
      additions: [
        {
          id: "git",
          binary: "/usr/lib/git-core/git-remote-https",
          host: "github.com",
          ports: [{ from: 443, to: 443 }],
        },
      ],
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(both, both)!,
    },
  };
  assert.throws(() => render({ ...context, revision }, routing), unsupported);
});
