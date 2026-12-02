import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  admitRepositoryNetworkPolicy,
  type RepositoryNetworkGrant,
} from "../../packages/contracts/src/repository-network-policy.ts";
import type {
  V1ConfigMap,
  V1Deployment,
  V1NetworkPolicy,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import {
  boxConfigFiles,
  compileStockRoutes,
  gitRoute,
  httpDestinations,
  responsesRoute,
  workspacePolicy,
} from "../../apps/controller/src/drivers/sandbox/strands-box-config.ts";
import { GITHUB_ACTIONS_DOWNLOADS_V1 } from "../../apps/controller/src/drivers/repo/github/actions-downloads.ts";
import { supportsStrandsBoxCredentialDeployment } from "../../apps/controller/src/composition/strands-box-credential-admission.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box.ts";
import {
  STOCK_RESPONSES_MATCH,
  stockModelDelivery,
  supportsStockPolicy,
  validateStockRevision,
} from "../../apps/controller/src/drivers/sandbox/strands-box-model.ts";
import {
  STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT,
  STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT,
  strandsBoxEndpointEgress,
  strandsBoxGatewayEgress,
  strandsBoxPublicHttps443Egress,
  strandsBoxResources,
  strandsBoxResourceInputs,
} from "../../apps/controller/src/drivers/sandbox/strands-box-resources.ts";
import { projectUncredentialedEgressBundle } from "../../packages/contracts/src/uncredentialed-egress.ts";
import {
  StrandsBoxSandboxDriver,
  validateConfiguration,
} from "../../apps/controller/src/drivers/sandbox/strands-box.ts";
import { startStockCredsd } from "../../deploy/runtime/strands-box/stock-credsd.mjs";
import type { OpenClawConfigurationDocument } from "../../packages/contracts/src/index.ts";
import {
  preparedHarness,
  preparedHarnessFixture,
  selection,
  stagedStockFixture,
} from "../fixtures/strands-box.ts";
import {
  gatewayRouting,
  routedGatewayConfiguration,
} from "../helpers/kubernetes-routed-scenarios.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

type Context = Parameters<typeof strandsBoxResources>[0];

const gateway = {
  host: "gateway.oce.svc",
  port: 18789,
};

function render(context: Context, options = selection(context.namespace.name)) {
  const dns = { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } };
  const inputs = strandsBoxResourceInputs(context, options, {}, dns, gatewayRouting);
  const resources = strandsBoxResources(
    context,
    options,
    "box",
    {},
    "a".repeat(64),
    "b".repeat(64),
    { ...gateway, egress: strandsBoxGatewayEgress(gatewayRouting) },
    inputs,
    [strandsBoxEndpointEgress({ cidr: "192.0.2.7/32", port: 443 })],
  );
  const pod = (resources.find(({ kind }) => kind === "Deployment") as V1Deployment).spec!.template
    .spec!;
  const data = (resources.find(({ kind }) => kind === "ConfigMap") as V1ConfigMap).data!;
  const network = (resources.find(({ kind }) => kind === "NetworkPolicy") as V1NetworkPolicy).spec!;
  return {
    pod,
    data,
    network,
    staticPolicy: inputs.networkPolicy,
    workload: JSON.parse(data["workload.json"]!),
  };
}

test("only the stock supervisor receives the API key and unmasked procfs", async () => {
  const context = await preparedHarness();
  const key = context.requirements.environment.find(({ name }) => name === "OPENAI_API_KEY");
  assert.ok(key && "valueFrom" in key);
  const { pod, data, network, staticPolicy, workload } = render(context);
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
    gatewayRouting.gatewayName,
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

  const receiver = render(context, selection());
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
  const defaultNone = await renderFiles(
    {
      ...policy,
      repositoryNetworkPolicy: admitRepositoryNetworkPolicy(
        [{ ...grants[0], apiLimits: { default: "none" } }],
        grants,
      )!,
    },
    delegation(grants),
  );
  assert.equal(defaultNone.status, 0, defaultNone.stderr);
});

test("boxConfigFiles assigns unique Cedar @id annotations across combined model and Git routes", () => {
  const grants = admitRepositoryNetworkPolicy(
    [
      { repository: "example/read", access: "read", apiLimits: { default: "none" } },
      { repository: "example/write", access: "write" },
    ],
    [
      { repository: "example/read", access: "read" },
      { repository: "example/write", access: "write" },
    ],
  )!.grants;
  const files = boxConfigFiles({
    name: "combined-agent",
    state: "/run/strands-box/state",
    policyFile: "/etc/strands-box/policy.dw",
    command: ["/opt/agent/entrypoint"],
    workspace: "/workspace",
    read: ["/workspace"],
    write: ["/workspace"],
    exec: ["/opt/agent/entrypoint", "/usr/bin/git"],
    network: { routes: [responsesRoute(), gitRoute(grants)] },
  });
  const policyIds = [...files["policy.dw"].matchAll(/^@id\("([^"]+)"\)/gmu)].map(([, id]) => id);
  assert.equal(policyIds.length, new Set(policyIds).size);
  assert.deepEqual(policyIds, [
    "connect_0_443",
    "request_0_443",
    "connect_1_443",
    "request_1_443",
    "workspace_shell",
    "workspace_files",
    "dev_null",
  ]);
  assert.match(
    files["policy.dw"],
    /@id\("request_0_443"\)[\s\S]*?api\.openai\.com[\s\S]*?\/v1\/responses/u,
  );
  assert.match(
    files["policy.dw"],
    /@id\("request_1_443"\)[\s\S]*?github\.com[\s\S]*?\/example\/read\.git\/info\/refs[\s\S]*?\/example\/write\.git\/git-receive-pack/u,
  );
  const toml = files["box.toml"];
  assert.ok(toml.includes("[experimental-features]\nsecret-sources = true\n"));
  assert.ok(
    toml.includes(
      '[egress.model]\ndestinations = ["api.openai.com:443/v1/responses"]\nsecret.ref = "env://OPENAI_API_KEY"\nsecret.inject = "phantom"\n',
    ),
  );
  assert.ok(
    toml.includes(
      '[egress.git]\ndestinations = ["github.com:443/example/read.git/info/refs","github.com:443/example/read.git/git-upload-pack","github.com:443/example/write.git/info/refs","github.com:443/example/write.git/git-upload-pack","github.com:443/example/write.git/git-receive-pack"]\nsecret.ref = "credsd://github"\nsecret.type = "token"\nsecret.env = "GITHUB_TOKEN"\nsecret.placement = "basic_auth"\nsecret.inject = "phantom"\n',
    ),
  );
  // Duplicate @id annotations passed directly to workspacePolicy must fail closed.
  assert.throws(
    () => workspacePolicy([responsesRoute().policy, gitRoute(grants).policy], "/workspace"),
    /Duplicate Cedar policy @id: connect_0_443/u,
  );
});

test("gitRoute validates canonical repository grants and permits only none apiLimits", () => {
  for (const apiLimits of [
    undefined,
    { default: "none" as const },
    { issues: "none" as const },
    { pull_requests: "none" as const },
    { default: "none" as const, issues: "none" as const, pull_requests: "none" as const },
  ]) {
    const grant: RepositoryNetworkGrant = {
      repository: "example/read",
      access: "read",
      ...(apiLimits !== undefined && { apiLimits }),
    };
    const route = gitRoute([grant]);
    assert.match(route.policy, /\/example\/read\.git\/info\/refs/u);
    assert.match(route.egress, /\[egress\.git\]/u);
  }
  for (const apiLimits of [
    { issues: "read" as const },
    { issues: "write" as const },
    { pull_requests: "read" as const },
    { pull_requests: "write" as const },
    { default: "none" as const, issues: "read" as const },
    { default: "none" as const, pull_requests: "write" as const },
  ]) {
    assert.throws(
      () => gitRoute([{ repository: "example/read", access: "read", apiLimits }]),
      /Git transport does not support API grants/u,
    );
  }
  assert.throws(() => gitRoute([]), /Git transport requires a repository grant/u);
  for (const invalid of [
    [{ repository: "../evil", access: "read" }],
    [{ repository: "owner/../evil", access: "read" }],
    [{ repository: "owner/repo.git", access: "read" }],
    [{ repository: "", access: "read" }],
    [{ repository: "Owner/Repo", access: "read" }],
    [{ repository: "owner/repo?foo=bar", access: "read" }],
    [
      { repository: "example/read", access: "read" },
      { repository: "example/read", access: "write" },
    ],
    [
      { repository: "example/write", access: "write" },
      { repository: "example/read", access: "read" },
    ],
  ]) {
    assert.throws(
      () => gitRoute(invalid as unknown as RepositoryNetworkGrant[]),
      /Git transport requires canonical repository grants/u,
    );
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
  const context = await preparedHarness();
  const { environment, files } = context.requirements;
  const model = environment.find((item) => item.name === "OPENAI_API_KEY");
  assert.ok(model && "valueFrom" in model);
  const unsupported = { code: "SANDBOX_HARNESS_UNSUPPORTED" };
  const withRequirements = (overrides: Partial<Context["requirements"]>) =>
    render({ ...context, requirements: { ...context.requirements, ...overrides } });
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
  assert.throws(() => render(context, selection("another-tenant")), unsupported);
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
    () => render({ ...context, revision: { ...context.revision, repositoryCredentials } }),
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
    () => render({ ...context, revision: { ...context.revision, sandboxPolicy } }),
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
  assert.throws(() => render({ ...context, revision }), unsupported);
});

test("a held stock revision projects material only on its launcher and refuses mismatched policies", async () => {
  const { staged, stagedOptions, context, route, allowed, deployment, sourceId, configurationId } =
    await stagedStockFixture();
  const { pod, workload, data } = render(staged, stagedOptions);
  assert.deepEqual(workload.stockStaged, { sourceId, configurationId });
  assert.deepEqual(workload.secretEnvironment, {});
  assert.doesNotMatch(data["box.toml"]!, /strands-material|strands-release/u);
  const legacy = render(context);
  assert.equal(data["policy.dw"], legacy.data["policy.dw"]);
  assert.equal(data["box.toml"], legacy.data["box.toml"]);
  assert.ok(!pod.containers.some((c) => c.env?.some((e) => e.valueFrom?.secretKeyRef)));
  for (const suffix of ["material", "release"]) {
    const volume = pod.volumes!.find(
      (v) => (v.secret?.secretName ?? v.configMap?.name) === `box-${suffix}`,
    )!;
    assert.equal((volume.secret ?? volume.configMap)?.optional, true);
    const users = [...pod.containers, ...pod.initContainers!].flatMap((c) =>
      (c.volumeMounts ?? [])
        .filter((m) => m.name === volume.name)
        .map((m) => [c.name, m.readOnly, m.subPath]),
    );
    assert.deepEqual(users, [["box-workload", true, undefined]]);
  }
  const refused = { code: "SANDBOX_HARNESS_UNSUPPORTED" };
  assert.throws(() => render(staged), refused);
  assert.throws(() => render(context, stagedOptions), refused);
  assert.throws(
    () => render({ ...staged, requirements: context.requirements }, stagedOptions),
    refused,
  );
  assert.throws(
    () => render({ ...staged, revision: { ...staged.revision, agentId: "other" } }, stagedOptions),
    refused,
  );
  // An executable-only authorization cannot become a grant to every process.
  for (const grants of [
    [{ ...route, binary: "/usr/bin/codex" }],
    [
      {
        ...route,
        subject: "agent" as const,
        requestPolicy: { ...route.requestPolicy, path: "/v1/**" },
      },
    ],
    [...allowed, { subject: "agent" as const, host: route.host, ports: route.ports }],
  ]) {
    for (const override of [
      { networkAccessPolicy: { allowed: grants } },
      { injectionPolicies: [{ bindingRef: "model", allowedRequests: grants }] },
    ]) {
      const revision = { ...staged.revision, credentialDeployment: { ...deployment, ...override } };
      assert.throws(() => render({ ...staged, revision }, stagedOptions), refused);
    }
  }
});

test("configuration validation accepts arm64, restricts amd64 to stockLauncher, and rejects unsupported architectures", () => {
  for (const options of [
    selection(undefined, "arm64"),
    selection("oce-tenant", "arm64"),
    selection("oce-tenant", "amd64"),
  ]) {
    assert.deepEqual(validateConfiguration(options), []);
  }
  const refused = [
    {
      path: "/kubernetes/nodeSelector",
      code: "INVALID_VALUE",
      message: "Select explicitly qualified ARM64 nodes, or AMD64 nodes with the stock launcher.",
    },
  ];
  // The receiver build refuses container-agent off Linux AArch64.
  assert.deepEqual(validateConfiguration(selection(undefined, "amd64")), refused);
  for (const nodeSelector of [
    { "oce-role": "agents" },
    { "kubernetes.io/arch": "" },
    { "kubernetes.io/arch": "ppc64le" },
  ] as Readonly<Record<string, string>>[]) {
    const options = selection("oce-tenant");
    const errors = validateConfiguration({
      ...options,
      kubernetes: { ...options.kubernetes, nodeSelector },
    });
    assert.deepEqual(errors, refused);
  }
});

test("stock AMD64 grants the x86-64 library directory and the receiver stays ARM64", async () => {
  const context = await preparedHarness();
  const exec = (library: string) =>
    `exec = ["/usr/bin/tini", "/usr/bin/env", "/usr/local/bin/node", "${library}", "/app/node_modules", "/opt/oce/runtime"]\n`;
  for (const namespace of [context.namespace.name, undefined]) {
    const arm = render(context, selection(namespace, "arm64"));
    assert.ok(arm.data["box.toml"]!.includes(exec("/usr/lib/aarch64-linux-gnu")));
  }
  const amd = render(context, selection(context.namespace.name, "amd64"));
  // Box grants the loader directory read-only and refuses an exec grant on usr/lib64.
  assert.ok(amd.data["box.toml"]!.includes(exec("/usr/lib/x86_64-linux-gnu")));
  assert.doesNotMatch(amd.data["box.toml"]!, /aarch64|lib64/u);
  assert.equal(amd.pod.nodeSelector?.["kubernetes.io/arch"], "amd64");
  assert.ok(!amd.pod.initContainers!.some(({ name }) => name === "prepare-shared-runtime"));
  for (const options of [
    selection(undefined, "amd64"),
    selection(context.namespace.name, "ppc64le"),
  ]) {
    assert.throws(() => render(context, options), { code: "SANDBOX_HARNESS_UNSUPPORTED" });
  }
});

test("stock seccomp generator validates reviewed ARM64 and AMD64 baselines and architectures", () => {
  const script = `
import hashlib, json, sys
sys.path.insert(0, "deploy/runtime/strands-box/profiles")
import seccomp

arm64_digest = "e3ac895975aa081e0425db9a5144c6f04d916eecd29c24b2eef5af0b5fd01b12"
amd64_digest = "78ff78a367b4eb58d9520e1e742bed04daf6ca9cd05260162b6e4d4393c99114"
assert arm64_digest in seccomp.BASELINES
assert amd64_digest in seccomp.BASELINES
assert seccomp.BASELINES[arm64_digest]["native"] == "SCMP_ARCH_AARCH64"
assert seccomp.BASELINES[amd64_digest]["native"] == "SCMP_ARCH_X86_64"

def make_linux(arches):
    return {
        "maskedPaths": sorted(seccomp.MASKED),
        "readonlyPaths": sorted(seccomp.READONLY),
        "seccomp": {
            "defaultAction": "SCMP_ACT_ERRNO",
            "architectures": arches,
            "syscalls": [{"names": ["read"], "action": "SCMP_ACT_ALLOW"}],
        },
    }

def digest_of(profile):
    return hashlib.sha256(json.dumps(profile, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

for arches, baseline_key in [
    (["SCMP_ARCH_AARCH64", "SCMP_ARCH_ARM"], arm64_digest),
    (["SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"], amd64_digest),
]:
    linux = make_linux(arches)
    try:
        seccomp.generate(linux)
        raise AssertionError("expected unreviewed baseline failure")
    except ValueError as err:
        assert str(err) == "unreviewed RuntimeDefault"

    custom = {digest_of(linux["seccomp"]): seccomp.BASELINES[baseline_key]}
    generated = seccomp.generate(linux, baselines=custom)
    assert generated["architectures"] == arches
    assert generated["defaultAction"] == "SCMP_ACT_ERRNO"
    added = generated["syscalls"][1:]
    names = {name for rule in added for name in rule["names"]}
    assert names == {"unshare", "mount", "pivot_root", "umount2"}
    # Only the reviewed flag combinations may be granted, including CLONE_NEWPID
    # (0x20000000) for isolation and the writable, executable tool remount (0x1026).
    for name, index, expected_flags in [
        ("unshare", 0, {0x10000000, 0x4C020000, 0x20000000}),
        ("mount", 3, {0x7, 0xE, 0xF, 0x1000, 0x1026, 0x1027, 0x102A, 0x102E, 0x102F, 0x5000, 0x44000}),
    ]:
        flags = set()
        for rule in generated["syscalls"]:
            if name in rule["names"]:
                assert rule["action"] == "SCMP_ACT_ALLOW" and len(rule.get("args", [])) == 1, rule
                arg = rule["args"][0]
                assert arg["index"] == index and arg["op"] == "SCMP_CMP_EQ", rule
                flags.add(arg["value"])
        assert flags == expected_flags, (arches, name, flags ^ expected_flags)
    assert len(linux["seccomp"]["syscalls"]) == 1

    wrong_key = amd64_digest if baseline_key == arm64_digest else arm64_digest
    try:
        seccomp.generate(linux, baselines={digest_of(linux["seccomp"]): seccomp.BASELINES[wrong_key]})
        raise AssertionError("expected architecture mismatch failure")
    except ValueError as err:
        assert str(err) == "unexpected RuntimeDefault architectures"

    bad_paths = make_linux(arches)
    bad_paths["maskedPaths"].pop()
    try:
        seccomp.generate(bad_paths, baselines=custom)
        raise AssertionError("expected path check failure")
    except ValueError as err:
        assert str(err) == "unreviewed containerd kernel paths"
`;
  const result = spawnSync("python3", ["-c", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("receiver seccomp generator script accepts ARM64 and AMD64 RuntimeDefault baselines", async (t) => {
  const dir = await temporaryDirectory(t, "strands-seccomp-");
  const scriptPath = new URL("../../scripts/generate-strands-box-seccomp.ts", import.meta.url)
    .pathname;
  const makeBaseline = (architectures: string[], extraSyscalls: unknown[] = []) => ({
    defaultAction: "SCMP_ACT_ERRNO",
    architectures,
    syscalls: [
      { names: ["clone3"], action: "SCMP_ACT_ERRNO", errnoRet: 38 },
      { names: ["read"], action: "SCMP_ACT_ALLOW" },
      ...extraSyscalls,
    ],
  });

  for (const [label, architectures, expectedQualification] of [
    ["arm64", ["SCMP_ARCH_AARCH64", "SCMP_ARCH_ARM"], "Linux ARM64"],
    ["amd64", ["SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"], "Linux x86-64"],
  ] as const) {
    const input = join(dir, `${label}-in.json`);
    const output = join(dir, `${label}-out.json`);
    await writeFile(input, JSON.stringify(makeBaseline([...architectures])));
    const run = spawnSync(process.execPath, [scriptPath, input, output], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const summary = JSON.parse(run.stdout);
    assert.ok(summary.qualification.startsWith(expectedQualification));
    const generated = JSON.parse(await readFile(output, "utf8"));
    assert.deepEqual(generated.architectures, [...architectures]);
    const names = new Set(generated.syscalls.flatMap((rule: { names: string[] }) => rule.names));
    for (const name of ["unshare", "mount", "pivot_root", "umount2"]) {
      assert.ok(names.has(name));
    }
  }

  const expanded = join(dir, "expanded.json");
  await writeFile(
    expanded,
    JSON.stringify(
      makeBaseline(["SCMP_ARCH_X86_64"], [{ names: ["mount"], action: "SCMP_ACT_ALLOW" }]),
    ),
  );
  const rejected = spawnSync(process.execPath, [scriptPath, expanded, join(dir, "never.json")], {
    encoding: "utf8",
  });
  assert.notEqual(rejected.status, 0);
});

test("staged Box with allowRepositoryAccess renders GitHub Git, PR API, gitconfig, and refresh Secret while refusing plugin bindings", async () => {
  const { staged, stagedOptions, route, deployment, sourceId, configurationId } =
    await stagedStockFixture();
  const repoSourceId = "src-github-app-1";
  const grant = stagedOptions.kubernetes.stockLauncher!.agentGrants![0]!;
  const repoOptions = {
    ...stagedOptions,
    kubernetes: {
      ...stagedOptions.kubernetes,
      stockLauncher: {
        ...stagedOptions.kubernetes.stockLauncher!,
        agentGrants: [
          {
            ...grant,
            allowRepositoryAccess: true,
          },
        ],
      },
    },
    policy: {
      ...stagedOptions.policy,
      network: {
        endpoints: [
          { host: "api.openai.com", ports: [443] },
          { host: "github.com", ports: [443] },
          { host: "api.github.com", ports: [443] },
        ],
      },
    },
  };
  assert.deepEqual(validateConfiguration(repoOptions), []);

  const gitInfo = {
    subject: "agent" as const,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http" as const,
      method: "GET" as const,
      path: "/acme/app.git/info/refs",
    },
  };
  const gitUpload = {
    subject: "agent" as const,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http" as const,
      method: "POST" as const,
      path: "/acme/app.git/git-upload-pack",
    },
  };
  const gitReceive = {
    subject: "agent" as const,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http" as const,
      method: "POST" as const,
      path: "/acme/app.git/git-receive-pack",
    },
  };
  const ghPrCreate = {
    subject: "agent" as const,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: {
      type: "http" as const,
      method: "POST" as const,
      path: "/repos/acme/app/pulls",
    },
  };
  const ghPublicMeta = {
    subject: "agent" as const,
    host: "api.github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/repos/acme/app" },
  };

  const namespaceId = staged.revision.namespaceId;
  const repoDeployment = {
    ...deployment,
    bindings: [
      deployment.bindings[0]!,
      {
        bindingRef: "repository",
        sourceRef: { kind: "credential_source" as const, namespaceId, id: repoSourceId },
        consumer: { kind: "repository" as const },
        projection: {
          environment: "GITHUB_TOKEN",
          presentation: "github_repository" as const,
        },
      },
    ],
    injectionPolicies: [
      deployment.injectionPolicies[0]!,
      { bindingRef: "repository", allowedRequests: [gitInfo, gitUpload, gitReceive, ghPrCreate] },
    ],
    networkAccessPolicy: {
      allowed: [
        { ...route, subject: "agent" as const },
        gitInfo,
        gitUpload,
        gitReceive,
        ghPrCreate,
        ghPublicMeta,
      ],
    },
  };

  assert.equal(staged.revision.harnessAuth?.method, "credential_source");
  const tokenServiceInstanceId = staged.revision.harnessAuth.tokenServiceInstanceId!;
  const repoContext: Context = {
    ...staged,
    revision: {
      ...staged.revision,
      credentialDeployment: repoDeployment,
      credentialSources: [
        { sourceId, sourceType: "static", tokenServiceInstanceId },
        { sourceId: repoSourceId, sourceType: "github-app-installation", tokenServiceInstanceId },
      ],
    },
    requirements: {
      ...staged.requirements,
      environment: [
        ...staged.requirements.environment,
        { name: "GITHUB_TOKEN", value: "should-be-stripped" },
      ],
    },
  };

  const { pod, workload, data } = render(repoContext, repoOptions);
  const toml = data["box.toml"]!;
  const policy = data["policy.dw"]!;

  assert.ok(toml.includes("[egress.model]"));
  assert.ok(toml.includes("[egress.github_git]"));
  assert.ok(toml.includes('secret.ref = "credsd://github_git"'));
  assert.ok(toml.includes('secret.env = "OCE_GITHUB_GIT_AUTH"'));
  assert.ok(toml.includes('secret.placement = "basic_auth"'));
  assert.ok(toml.includes("[egress.github_api]"));
  assert.ok(toml.includes('secret.ref = "credsd://github_api"'));
  assert.ok(toml.includes('secret.env = "GITHUB_TOKEN"'));
  assert.ok(toml.includes('"/usr/bin/git"'));
  assert.ok(toml.includes('"/usr/local/bin/gh"'));
  assert.ok(toml.includes('"/usr/bin/curl"'));
  assert.ok(toml.includes('secret.prefix = "token "'));
  assert.ok(toml.includes("[agent.env]"));
  assert.ok(toml.includes('GIT_CONFIG_GLOBAL = "/home/node/tmp/gitconfig"'));
  assert.ok(toml.includes('GH_CONFIG_DIR = "/home/node/tmp/gh"'));
  assert.ok(toml.includes('TMPDIR = "/home/node/tmp"'));
  assert.doesNotMatch(toml, /strands-material|strands-release|strands-refresh/u);

  // Policy includes exact routes, public GET /repos/acme/app, admitted host tool spawns
  // (git/gh/curl), and read-only OCE skills.
  assert.ok(
    policy.includes(
      'context.input.method == "POST" && context.input.path == "/repos/acme/app/pulls"',
    ),
  );
  assert.ok(
    policy.includes('context.input.method == "GET" && context.input.path == "/repos/acme/app"'),
  );
  assert.ok(policy.includes('@id("admitted_tools")'));
  assert.ok(policy.includes('action == Box::Action::"shell:spawn"'));
  assert.ok(policy.includes('context.input.program_path == "/usr/bin/git"'));
  assert.ok(policy.includes('context.input.program_path == "/usr/local/bin/gh"'));
  assert.ok(policy.includes('context.input.program_path == "/usr/bin/curl"'));
  assert.ok(policy.includes('@id("oce_skills")'));
  assert.ok(policy.includes('context.input.path like "/usr/local/lib/oce/skills/*"'));

  // inner.mjs writes /home/node/tmp/gitconfig with phantom Basic extraHeader (no /bin/sh).
  assert.equal(workload.environment.GIT_CONFIG_GLOBAL, "/home/node/tmp/gitconfig");
  assert.equal(workload.environment.GIT_TERMINAL_PROMPT, "0");
  assert.ok(toml.includes('GIT_TERMINAL_PROMPT = "0"'));
  assert.equal(workload.environment.GITHUB_TOKEN, undefined);
  assert.deepEqual(workload.secretEnvironment, {});
  assert.deepEqual(workload.stockStaged, {
    sourceId,
    configurationId,
    sources: [
      {
        sourceId,
        bindingRef: "model",
        environment: "OPENAI_API_KEY",
        presentation: "bearer",
        rotating: false,
      },
      {
        sourceId: repoSourceId,
        bindingRef: "repository",
        environment: "GITHUB_TOKEN",
        presentation: "github_repository",
        rotating: true,
        credsd: ["github_git", "github_api"],
      },
    ],
  });

  // stock-refresh volume exists and is mounted RO ONLY on box-workload.
  const refreshVolume = pod.volumes!.find((v) => v.name === "stock-refresh")!;
  assert.equal(refreshVolume.secret?.secretName, "box-refresh");
  assert.equal(refreshVolume.secret?.optional, true);
  assert.equal(refreshVolume.secret?.defaultMode, 0o440);
  const refreshMounts = [...pod.containers, ...pod.initContainers!].flatMap((c) =>
    (c.volumeMounts ?? [])
      .filter((m) => m.name === "stock-refresh")
      .map((m) => [c.name, m.mountPath, m.readOnly, m.subPath]),
  );
  assert.deepEqual(refreshMounts, [["box-workload", "/run/strands-refresh", true, undefined]]);

  // Plugin-bound managed API Sources are refused by stock Strands Box.
  const vendorRequest = {
    subject: "agent" as const,
    host: "api.vendor.example",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/items" },
  };
  const pluginDeployment = {
    ...repoDeployment,
    bindings: [
      ...repoDeployment.bindings,
      {
        bindingRef: "plugin:vendor:api-key",
        sourceRef: { kind: "credential_source" as const, namespaceId, id: "src-static-api-1" },
        consumer: {
          kind: "plugin" as const,
          pluginId: "vendor",
          requirement: "api-key",
          connection: "default",
        },
        projection: { environment: "VENDOR_API_KEY", presentation: "bearer" as const },
      },
    ],
    injectionPolicies: [
      ...repoDeployment.injectionPolicies,
      { bindingRef: "plugin:vendor:api-key", allowedRequests: [vendorRequest] },
    ],
    networkAccessPolicy: {
      allowed: [...repoDeployment.networkAccessPolicy.allowed, vendorRequest],
    },
  };
  assert.equal(
    supportsStockPolicy(pluginDeployment, {
      endpoints: [
        ...repoOptions.policy.network.endpoints,
        { host: "api.vendor.example", ports: [443] },
      ],
      allowRepositoryAccess: true,
    }),
    false,
  );
});

test("stock-credsd serves rotating tokens over Unix socket and reloads renewals from tokens.json", async (t) => {
  const dir = await temporaryDirectory(t, "strands-credsd-");
  const socketPath = join(dir, "credsd.sock");
  const refreshPath = join(dir, "tokens.json");
  let nowMs = Date.parse("2026-12-01T00:00:00.000Z");
  const server = await startStockCredsd({
    socketPath,
    refreshPath,
    now: () => nowMs,
    credentials: [
      {
        credential: "github_git",
        sourceId: "src-gh",
        format: "github_basic",
        initial: {
          version: "v1",
          value: "ghs_initialtoken1234567890",
          expiresAt: "2026-12-01T01:00:00.000Z",
        },
      },
      {
        credential: "github_api",
        sourceId: "src-gh",
        format: "bearer",
        initial: {
          version: "v1",
          value: "ghs_initialtoken1234567890",
          expiresAt: "2026-12-01T01:00:00.000Z",
        },
      },
    ],
  });

  const rpc = (payload: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const client = createConnection(socketPath);
      let buf = "";
      client.setEncoding("utf8");
      client.on("error", reject);
      client.on("data", (chunk) => {
        buf += chunk;
        const idx = buf.indexOf("\n");
        if (idx !== -1) {
          client.end();
          resolve(JSON.parse(buf.slice(0, idx)));
        }
      });
      client.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, ...payload })}\n`);
    });

  try {
    assert.deepEqual((await rpc({ method: "system/health" })).result, { protocol: 1 });
    assert.deepEqual((await rpc({ method: "credential/list" })).result, {
      credentials: [
        { credential: "github_git", kind: "access_token" },
        { credential: "github_api", kind: "access_token" },
      ],
    });
    assert.deepEqual(
      (await rpc({ method: "credential/get", params: { credential: "github_git" } })).result,
      {
        material: {
          type: "access_token",
          token: "x-access-token:ghs_initialtoken1234567890",
          token_type: "Bearer",
        },
        expires_at: "2026-12-01T01:00:00.000Z",
      },
    );
    assert.deepEqual(
      (await rpc({ method: "credential/get", params: { credential: "github_api" } })).result,
      {
        material: {
          type: "access_token",
          token: "ghs_initialtoken1234567890",
          token_type: "Bearer",
        },
        expires_at: "2026-12-01T01:00:00.000Z",
      },
    );

    // Renewed token written to tokens.json is immediately picked up.
    await writeFile(
      refreshPath,
      JSON.stringify({
        tokens: {
          "src-gh": {
            version: "v2",
            value: "ghs_renewedtoken0987654321",
            expiresAt: "2026-12-01T02:00:00.000Z",
          },
        },
      }),
    );
    assert.deepEqual(
      (await rpc({ method: "credential/get", params: { credential: "github_git" } })).result,
      {
        material: {
          type: "access_token",
          token: "x-access-token:ghs_renewedtoken0987654321",
          token_type: "Bearer",
        },
        expires_at: "2026-12-01T02:00:00.000Z",
      },
    );

    // Unknown credential returns CREDENTIAL_NOT_FOUND.
    const missing = await rpc({ method: "credential/get", params: { credential: "nope" } });
    assert.equal(
      (missing.error as { data?: { code?: string } }).data?.code,
      "CREDENTIAL_NOT_FOUND",
    );

    // Expired credential returns REAUTH_REQUIRED.
    nowMs = Date.parse("2026-12-01T02:00:01.000Z");
    const expired = await rpc({ method: "credential/get", params: { credential: "github_api" } });
    assert.equal((expired.error as { data?: { code?: string } }).data?.code, "REAUTH_REQUIRED");
  } finally {
    server.close();
  }
});

test("httpDestinations deduplicates trailing-slash equivalent paths and retains the broader path in both orderings", () => {
  const getItems = {
    subject: "agent" as const,
    host: "api.vendor.test",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/items" },
  };
  const postItemsSlash = {
    subject: "agent" as const,
    host: "api.vendor.test",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST" as const, path: "/v1/items/" },
  };
  const postItemsChild = {
    subject: "agent" as const,
    host: "api.vendor.test",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST" as const, path: "/v1/items/create" },
  };
  for (const matches of [
    [getItems, postItemsSlash, postItemsChild],
    [postItemsSlash, getItems, postItemsChild],
  ]) {
    assert.deepEqual(httpDestinations(matches), ["api.vendor.test:443/v1/items"]);
  }
});

test("admission policy renderer restricts stock-refresh Secret exclusively to staged box-workload", () => {
  const script = join(process.cwd(), "deploy/runtime/strands-box/admission/render.mjs");
  const run = spawnSync(
    process.execPath,
    [
      script,
      "oce-tenant",
      `registry.example/strands-box@sha256:${"a".repeat(64)}`,
      "system:serviceaccount:oce-system:occ-worker",
    ],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  const rendered = run.stdout;
  assert.ok(rendered.includes("stock-refresh"));
  assert.ok(rendered.includes("/run/strands-refresh"));
  assert.ok(rendered.includes("tokens.json"));
});

test("custom Dedicated Codex configurations reach the revision listener in stock and receiver modes", async () => {
  const driver = new StrandsBoxSandboxDriver(selection("oce-tenant"), {
    id: "strands",
    authentication: { mode: "inCluster" },
    dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
    routing: gatewayRouting,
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
    const { context, objects } = await preparedHarnessFixture(raw, driver);
    // Compute renders the Gateway's document from the revision: only references to the
    // listener, its token and its certificate, and no caller header on that connection.
    const gatewayDocument = [...objects.values()].find(
      (object) => object.kind === "ConfigMap" && object.data?.["openclaw.json"] !== undefined,
    );
    assert.ok(gatewayDocument);
    const { codex } = JSON.parse(gatewayDocument.data["openclaw.json"]).plugins.entries;
    // Compute adds its own native hook relay to the same block.
    const { nativeHookRelay: _relay, ...appServer } = codex.config.appServer;
    assert.deepEqual(
      [codex.enabled, appServer],
      [
        true,
        {
          ...(expectedApprovalLine !== undefined && { approvalPolicy: "on-request" }),
          mode: "guardian",
          transport: "websocket",
          url: "${APP_SERVER_URL}",
          authToken: "${APP_SERVER_TOKEN}",
          tlsPeerCertificate: "${OPENCLAW_HARNESS_TLS_PEER_CERTIFICATE}",
          sandbox: "danger-full-access",
          approvalsReviewer: "user",
        },
      ],
    );
    const configToml = context.requirements.files.find((file) => file.name === "config.toml");
    assert.ok(configToml);
    if (expectedApprovalLine === undefined) {
      assert.doesNotMatch(configToml.content, /approval_policy/u);
    } else {
      assert.match(configToml.content, new RegExp(expectedApprovalLine, "u"));
    }

    const stock = render(context, selection(context.namespace.name));
    assert.equal(stock.workload.stockTransport, true);
    assert.match(stock.data["box.toml"]!, /secret\.inject = "phantom"/u);

    const receiver = render(context, selection());
    assert.match(receiver.data["box.toml"]!, /container-agent = true/u);
  }
});

test("Strands Box public-https-443 mode validates excludedCidrs, renders CIDR-except egress, and compiles grouped GET-only Actions downloads without egress credential blocks", async () => {
  const base = selection("oce-tenant");
  const stockWithRepo = {
    ...base,
    kubernetes: {
      ...base.kubernetes,
      stockLauncher: {
        namespace: "oce-tenant",
        agentGrants: [
          {
            profile: "openai-responses" as const,
            agentId: "agent-1",
            sourceId: "source-1",
            allowRepositoryAccess: true,
          },
        ],
      },
    },
    policy: {
      network: {
        endpoints: [
          { host: "api.openai.com", ports: [443] },
          { host: "github.com", ports: [443] },
          { host: "api.github.com", ports: [443] },
        ],
        egressMode: "public-https-443" as const,
        excludedCidrs: ["11.64.0.0/16", "198.19.0.0/16", "2001:DB8:1::/48"],
      },
    },
  };
  assert.deepEqual(validateConfiguration(stockWithRepo), []);

  const driverSelection = {
    id: "strands-box-sandbox",
    authentication: { mode: "inCluster" as const },
    dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
    routing: gatewayRouting,
  };

  // Stock Box defaults to public-https-443 with omitted egressMode and omitted excludedCidrs,
  // enabling Actions downloads by default when allowRepositoryAccess is true.
  const defaultStockWithRepo = {
    ...stockWithRepo,
    policy: {
      network: {
        endpoints: stockWithRepo.policy.network.endpoints,
      },
    },
  };
  assert.deepEqual(validateConfiguration(defaultStockWithRepo), []);
  const defaultStockDriver = new StrandsBoxSandboxDriver(defaultStockWithRepo, driverSelection);
  assert.equal(defaultStockDriver.networkEgressMode, "public-https-443");
  assert.equal(defaultStockDriver.agentResponsesGrant?.allowActionsDownloads, true);

  // Explicit egressMode: "public-https-443" also accepts omitted excludedCidrs (built-in ranges still apply).
  const explicitPublicNoCidrs = {
    ...stockWithRepo,
    policy: {
      network: {
        endpoints: stockWithRepo.policy.network.endpoints,
        egressMode: "public-https-443" as const,
      },
    },
  };
  assert.deepEqual(validateConfiguration(explicitPublicNoCidrs), []);
  assert.equal(
    new StrandsBoxSandboxDriver(explicitPublicNoCidrs, driverSelection).networkEgressMode,
    "public-https-443",
  );

  // Explicit pinned-endpoints hardening opt-out disables Actions downloads on Stock Box.
  const pinnedOptOut = {
    ...stockWithRepo,
    policy: {
      network: {
        endpoints: stockWithRepo.policy.network.endpoints,
        egressMode: "pinned-endpoints" as const,
      },
    },
  };
  assert.deepEqual(validateConfiguration(pinnedOptOut), []);
  const pinnedOptOutDriver = new StrandsBoxSandboxDriver(pinnedOptOut, driverSelection);
  assert.equal(pinnedOptOutDriver.networkEgressMode, "pinned-endpoints");
  assert.equal(pinnedOptOutDriver.agentResponsesGrant?.allowActionsDownloads, false);

  // Receiver mode (no stockLauncher) still defaults to pinned-endpoints and accepts non-443 ports.
  const receiverDefault = {
    ...selection(),
    policy: {
      network: {
        endpoints: [{ host: "model.example.test", ports: [31443] }],
      },
    },
  };
  assert.deepEqual(validateConfiguration(receiverDefault), []);
  assert.equal(
    new StrandsBoxSandboxDriver(receiverDefault, driverSelection).networkEgressMode,
    "pinned-endpoints",
  );
  // Receiver mode with omitted egressMode still rejects excludedCidrs because receiver defaults to pinned-endpoints.
  assert.ok(
    validateConfiguration({
      ...selection(),
      policy: {
        network: {
          endpoints: [{ host: "api.openai.com", ports: [443] }],
          excludedCidrs: ["11.64.0.0/16"],
        },
      },
    }).length > 0,
  );

  // Empty excludedCidrs array [] is still rejected under public-https-443 (both explicit and stock default).
  const emptyExcludedCidrs = {
    ...stockWithRepo,
    policy: {
      network: {
        endpoints: stockWithRepo.policy.network.endpoints,
        egressMode: "public-https-443" as const,
        excludedCidrs: [],
      },
    },
  };
  assert.ok(validateConfiguration(emptyExcludedCidrs).length > 0);
  assert.throws(() => new StrandsBoxSandboxDriver(emptyExcludedCidrs, driverSelection), {
    name: "ConfigurationValidationError",
  });
  assert.throws(
    () => strandsBoxPublicHttps443Egress(["not-a-cidr"]),
    /Invalid Strands Box excluded/u,
  );

  // Built-in IPv4/IPv6 exclusions always render when excludedCidrs is omitted or empty.
  assert.deepEqual(strandsBoxPublicHttps443Egress(), [
    {
      to: [
        {
          ipBlock: {
            cidr: "0.0.0.0/0",
            except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT],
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

  // Invalid excludedCidrs, non-443 ports, and mismatched allowActionsDownloads are rejected.
  assert.ok(
    validateConfiguration({
      ...stockWithRepo,
      policy: {
        network: {
          endpoints: stockWithRepo.policy.network.endpoints,
          egressMode: "pinned-endpoints",
          excludedCidrs: ["11.64.0.0/16"],
        },
      },
    }).length > 0,
  );
  for (const badCidr of [
    "0.0.0.0/0",
    "::/0",
    "10.0.0.1/8",
    "fc00::1/7",
    "not-a-cidr",
    "10.0.0.0/33",
  ]) {
    assert.ok(
      validateConfiguration({
        ...stockWithRepo,
        policy: { network: { ...stockWithRepo.policy.network, excludedCidrs: [badCidr] } },
      }).length > 0,
      `expected ${badCidr} to fail validation`,
    );
  }
  assert.ok(
    validateConfiguration({
      ...stockWithRepo,
      policy: {
        network: {
          ...stockWithRepo.policy.network,
          excludedCidrs: ["2001:db8:1::/48", "2001:DB8:1:0::/48"],
        },
      },
    }).length > 0,
  );
  assert.ok(
    validateConfiguration({
      ...stockWithRepo,
      kubernetes: {
        ...stockWithRepo.kubernetes,
        stockLauncher: {
          namespace: "oce-tenant",
          agentGrants: [
            {
              profile: "openai-responses",
              agentId: "agent-1",
              sourceId: "source-1",
              allowRepositoryAccess: true,
              allowActionsDownloads: true,
            },
          ],
        },
      },
      policy: {
        network: {
          endpoints: stockWithRepo.policy.network.endpoints,
          egressMode: "pinned-endpoints",
        },
      },
    }).length > 0,
  );

  const publicEgress = strandsBoxPublicHttps443Egress([
    "10.0.0.0/8",
    "198.19.0.0/16",
    "FC00::/7",
    "2001:DB8:1::/48",
  ]);
  assert.deepEqual(publicEgress, [
    {
      to: [
        {
          ipBlock: {
            cidr: "0.0.0.0/0",
            except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT, "198.19.0.0/16"],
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
            except: [...STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT, "2001:db8:1::/48"],
          },
        },
      ],
      ports: [{ protocol: "TCP", port: 443 }],
    },
  ]);

  const actionsMatches = projectUncredentialedEgressBundle(GITHUB_ACTIONS_DOWNLOADS_V1, {
    subject: "agent",
  });
  const gitReadMatch = {
    subject: "agent" as const,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET", path: "/acme/app.git/info/refs" },
  };
  const policy = {
    networkAccessPolicy: {
      allowed: [STOCK_RESPONSES_MATCH, gitReadMatch, ...actionsMatches],
    },
    bindings: [
      {
        bindingRef: "model",
        sourceRef: { kind: "credential_source" as const, namespaceId: "ns-1", id: "source-1" },
        consumer: { kind: "model" as const, providerId: "openai" },
        projection: { environment: "OPENAI_API_KEY", presentation: "bearer" as const },
      },
      {
        bindingRef: "repository",
        sourceRef: { kind: "credential_source" as const, namespaceId: "ns-1", id: "repo-1" },
        consumer: { kind: "repository" as const },
        projection: { environment: "GITHUB_TOKEN", presentation: "github_repository" as const },
      },
    ],
    injectionPolicies: [
      { bindingRef: "model", allowedRequests: [STOCK_RESPONSES_MATCH] },
      { bindingRef: "repository", allowedRequests: [gitReadMatch] },
    ],
  };

  // Admitted by default (egressMode omitted or public-https-443), refused under pinned-endpoints or explicit opt-out.
  assert.equal(
    supportsStockPolicy(policy, {
      endpoints: stockWithRepo.policy.network.endpoints,
      allowRepositoryAccess: true,
    }),
    true,
  );
  assert.equal(
    supportsStockPolicy(policy, {
      endpoints: stockWithRepo.policy.network.endpoints,
      allowRepositoryAccess: true,
      egressMode: "public-https-443",
    }),
    true,
  );
  assert.equal(
    supportsStockPolicy(policy, {
      endpoints: stockWithRepo.policy.network.endpoints,
      allowRepositoryAccess: true,
      egressMode: "pinned-endpoints",
    }),
    false,
  );
  assert.equal(
    supportsStockPolicy(policy, {
      endpoints: stockWithRepo.policy.network.endpoints,
      allowRepositoryAccess: true,
      egressMode: "public-https-443",
      allowActionsDownloads: false,
    }),
    false,
  );
  // Non-GET method on an Actions download host must be refused.
  assert.equal(
    supportsStockPolicy(
      {
        ...policy,
        networkAccessPolicy: {
          allowed: [
            STOCK_RESPONSES_MATCH,
            gitReadMatch,
            {
              subject: "agent",
              host: "results-receiver.actions.githubusercontent.com",
              ports: [{ from: 443, to: 443 }],
              requestPolicy: { type: "http", method: "POST", path: "/**" },
            },
          ],
        },
      },
      {
        endpoints: stockWithRepo.policy.network.endpoints,
        allowRepositoryAccess: true,
        egressMode: "public-https-443",
      },
    ),
    false,
  );

  // Cedar groups all 141 uncredentialed Actions download hosts into ONE compact .contains() GET-only rule with ZERO [egress.*] blocks!
  const compiled = compileStockRoutes(policy);
  const files = boxConfigFiles({
    name: "actions-agent",
    state: "/run/strands-box/state",
    policyFile: "/etc/strands-box/policy.dw",
    command: ["/opt/agent/entrypoint"],
    workspace: "/home/node/workspace",
    read: ["/home/node/workspace"],
    write: ["/home/node/workspace"],
    exec: ["/opt/agent/entrypoint", "/usr/bin/git", "/usr/local/bin/gh"],
    network: { routes: compiled.routes },
  });
  const cedar = files["policy.dw"];
  const toml = files["box.toml"];
  assert.ok(cedar.includes(".contains(context.input.host) && context.input.port == 443"));
  assert.ok(
    cedar.includes(
      'context.input.intercepted && context.input.method == "GET" && context.input.path like "/*"',
    ),
  );
  assert.equal(
    [...cedar.matchAll(/@id\("request_\d+_443"\)/gu)].length,
    3,
    "expected exactly 3 http:request rules (model, github.com, and 1 grouped Actions download rule)",
  );
  assert.doesNotMatch(toml, /results-receiver|blob\.core\.windows\.net/u);

  // Saved-revision recovery preserves frozen Actions downloads when allowActionsDownloads is toggled to false.
  const {
    staged,
    deployment: stagedDeployment,
    stagedOptions,
    route,
    sourceId,
  } = await stagedStockFixture();
  const stagedGrant = stagedOptions.kubernetes.stockLauncher!.agentGrants![0]!;
  const optedOutOptions = {
    ...stagedOptions,
    kubernetes: {
      ...stagedOptions.kubernetes,
      stockLauncher: {
        ...stagedOptions.kubernetes.stockLauncher!,
        agentGrants: [
          {
            ...stagedGrant,
            allowRepositoryAccess: true,
            allowActionsDownloads: false,
          },
        ],
      },
    },
    policy: {
      ...stagedOptions.policy,
      network: {
        endpoints: [
          { host: "api.openai.com", ports: [443] },
          { host: "github.com", ports: [443] },
          { host: "api.github.com", ports: [443] },
        ],
      },
    },
  };
  assert.deepEqual(validateConfiguration(optedOutOptions), []);
  const savedNamespaceId = staged.revision.namespaceId;
  const repoSourceId = "src-github-app-recovery";
  const savedPolicy = {
    ...stagedDeployment,
    bindings: [
      stagedDeployment.bindings[0]!,
      {
        bindingRef: "repository",
        sourceRef: {
          kind: "credential_source" as const,
          namespaceId: savedNamespaceId,
          id: repoSourceId,
        },
        consumer: { kind: "repository" as const },
        projection: {
          environment: "GITHUB_TOKEN",
          presentation: "github_repository" as const,
        },
      },
    ],
    injectionPolicies: [
      stagedDeployment.injectionPolicies[0]!,
      { bindingRef: "repository", allowedRequests: [gitReadMatch] },
    ],
    networkAccessPolicy: {
      allowed: [{ ...route, subject: "agent" as const }, gitReadMatch, ...actionsMatches],
    },
  };
  assert.equal(staged.revision.harnessAuth?.method, "credential_source");
  const tokenServiceInstanceId = staged.revision.harnessAuth.tokenServiceInstanceId!;
  const savedContext: Context = {
    ...staged,
    revision: {
      ...staged.revision,
      sandboxPolicy: {
        ...staged.revision.sandboxPolicy!,
        repositoryNetworkPolicy: admitRepositoryNetworkPolicy(
          [{ repository: "acme/app", access: "read" }],
          [{ repository: "acme/app", access: "read" }],
        )!,
      },
      credentialDeployment: savedPolicy,
      credentialSources: [
        { sourceId, sourceType: "static", tokenServiceInstanceId },
        { sourceId: repoSourceId, sourceType: "github-app-installation", tokenServiceInstanceId },
      ],
      repositoryCredentials: {
        authorization: "credential_source",
        driver: { id: "repo", implementation: "github" },
        bindings: [
          {
            backendId: "github-backend",
            repositoryRef: "app",
            profile: "github-repository",
            grant: {
              providerInstanceId: "github-provider",
              repositoryId: "1001",
              grantId: "grant-1",
            },
          },
        ],
      },
    },
  };
  const recoveredStaged = validateStockRevision(savedContext.revision, optedOutOptions);
  assert.equal(recoveredStaged.sourceId, sourceId);
  assert.ok(stockModelDelivery(savedContext, optedOutOptions));
  const renderedRecovered = render(savedContext, optedOutOptions);
  assert.ok(
    renderedRecovered.data["policy.dw"]!.includes(
      ".contains(context.input.host) && context.input.port == 443",
    ),
  );
  assert.doesNotMatch(
    renderedRecovered.data["box.toml"]!,
    /results-receiver|blob\.core\.windows\.net/u,
  );

  // Fresh admission honors allowActionsDownloads: false; Worker recovery preserves the saved revision.
  const optedOutDriver = new StrandsBoxSandboxDriver(optedOutOptions, {
    ...driverSelection,
    id: staged.revision.sandboxDriverId!,
  });
  const optedOutProxy = new StrandsBoxCredentialProxyDriver(optedOutDriver);
  assert.equal(
    supportsStrandsBoxCredentialDeployment({
      sandbox: optedOutDriver,
      proxy: optedOutProxy,
      policy: savedPolicy,
    }),
    false,
  );
  assert.equal(
    supportsStrandsBoxCredentialDeployment({
      sandbox: optedOutDriver,
      proxy: optedOutProxy,
      policy: savedPolicy,
      enforceAdmissionOptOut: false,
    }),
    true,
  );
});
