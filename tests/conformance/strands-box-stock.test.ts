import {
  githubIssueCreationRequest,
  githubRepositoryGitRequests,
  githubRepositoryMetadataRequest,
  githubPullRequestCreationRequest,
  githubRepositoryReadForAgent,
  githubRepositoryReadRequests,
  githubRepositoryWriteRequests,
} from "../../apps/controller/src/drivers/repo/github/access/registry.ts";
import {
  MIXED_WRITE_ADMITTED,
  MIXED_WRITE_REFUSED,
  UNIFORM_WRITE_ADMITTED,
  UNIFORM_WRITE_REFUSED,
  WRITE_TRAVERSAL_REFUSED,
  type GitHubWriteCase,
} from "./github-repository-write-cases.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import {
  admitRepositoryNetworkPolicy,
  type RepositoryNetworkGrant,
} from "../../packages/contracts/src/repository-network-policy.ts";
import { isAllowedDirectCredentialEnvironment } from "../../packages/contracts/src/secret-bindings.ts";
import type {
  V1ConfigMap,
  V1Deployment,
  V1NetworkPolicy,
  V1Pod,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import {
  boxConfigFiles,
  compileStockPolicy,
  compileStockRoutes,
  gitRoute,
  httpDestinations,
  parseStrandsBoxExcludedCidr,
  responsesRoute,
  workspacePolicy,
} from "../../apps/controller/src/drivers/sandbox/strands-box/config.ts";
import {
  injectionRequestMatch,
  type CredentialInjectionRule,
  type DeploymentPolicy,
  type DeploymentRequestMatch,
} from "../../packages/contracts/src/index.ts";
import { supportsStrandsBoxCredentialDeployment } from "../../apps/controller/src/composition/strands-box-credential-admission.ts";
import { StrandsBoxCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/strands-box/driver.ts";
import {
  supportsStockPolicy,
  validStockConfiguration,
} from "../../apps/controller/src/drivers/sandbox/strands-box/model.ts";
import { githubActionsDownloadGrants } from "../../apps/controller/src/drivers/repo/github/actions-downloads.ts";
import {
  PUBLIC_GIT_READ_CEDAR_PREDICATES,
  STOCK_RESPONSES_MATCH,
  STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME,
  stockModelDelivery,
  strandsBoxPublicGitReadRule,
  validateStockRevision,
} from "../../apps/controller/src/drivers/sandbox/strands-box/model.ts";
import {
  STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT,
  STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT,
  strandsBoxEndpointEgress,
  strandsBoxGatewayEgress,
  strandsBoxPublicHttps443Egress,
  strandsBoxResources,
  strandsBoxResourceInputs,
} from "../../apps/controller/src/drivers/sandbox/strands-box/resources.ts";
import { sandboxDeploymentNetworkRequests } from "../../packages/contracts/src/sandbox-deployment-network.ts";
import {
  StrandsBoxSandboxDriver,
  validateConfiguration,
} from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import { startStockCredsd } from "../../deploy/runtime/strands-box/stock-credsd.mjs";
import { stockGitConfig } from "../../deploy/runtime/strands-box/stock-guard.mjs";
import type { OpenClawConfigurationDocument } from "../../packages/contracts/src/index.ts";
import {
  boxWorkspaceProgram,
  credsdClient,
  credsdLease,
  credsdSocketPath,
  preparedHarness,
  preparedHarnessFixture,
  selection,
  stagedStockFixture,
} from "../fixtures/strands-box.ts";
import {
  gatewayRouting,
  routedGatewayConfiguration,
} from "../helpers/kubernetes-routed-scenarios.mjs";
import {
  fileProgram,
  openReceipt,
  workspaceChecks,
  workspaceClaim,
} from "../helpers/strands-stock-workspaces.ts";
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
  const deployment = resources.find(({ kind }) => kind === "Deployment") as V1Deployment;
  const pod = deployment.spec!.template.spec!;
  const data = (resources.find(({ kind }) => kind === "ConfigMap") as V1ConfigMap).data!;
  const network = (resources.find(({ kind }) => kind === "NetworkPolicy") as V1NetworkPolicy).spec!;
  return {
    deployment,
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

  // Replaying a supervisor binding on the direct receiver would give Codex the key.
  assert.throws(() => render(context, selection()), { code: "SANDBOX_HARNESS_UNSUPPORTED" });
  const receiver = render(await preparedHarness("direct"), selection());
  assert.deepEqual(receiver.workload.gateway, { ...gateway, egress: receiver.network.egress![0] });
  assert.equal(receiver.pod.runtimeClassName, undefined);
  assert.ok(receiver.pod.containers.every((c) => !c.securityContext?.procMount));
  assert.match(receiver.data["box.toml"]!, /container-agent = true/u);
  assert.match(receiver.workload.secretEnvironment.OPENAI_API_KEY, /^\/run\/strands-secrets\//u);
});

test("stock Box keeps one workspace claim per Agent across revisions", async () => {
  // Prepare each revision through Compute. Match the stock Pod's two mounts to the
  // actual claim object, independently of the implementation's naming convention.
  async function claim(agentId: string, revision: number) {
    const id = "rev_" + randomUUID();
    const { context, objects } = await preparedHarnessFixture(undefined, undefined, {
      identity: { agentId, revision, id, servicePrincipalId: `service-agent-${agentId}` },
    });
    assert.equal(context.revision.id, id);
    const name = workspaceClaim(render(context).pod);
    const pvc = [...objects.values()].find(
      (object) =>
        object.kind === "PersistentVolumeClaim" &&
        object.metadata.namespace === context.namespace.name &&
        object.metadata.name === name,
    );
    assert.ok(pvc, "The stock Pod must use a claim prepared in its tenant.");
    assert.equal(pvc.metadata.annotations["openclaw.dev/namespace-id"], context.namespace.id);
    assert.equal(pvc.metadata.annotations["openclaw.dev/agent-id"], agentId);
    return { tenant: context.namespace.name, name };
  }
  const a = "agt_" + randomUUID();
  const b = "agt_" + randomUUID();
  const first = await claim(a, 1);
  const peer = await claim(b, 1);
  assert.equal(peer.tenant, first.tenant);
  assert.notEqual(peer.name, first.name);
  assert.deepEqual(await claim(a, 2), first);
});

const linuxFiles = {
  skip: process.platform !== "linux" && "The file checks use Linux /proc/self/fd.",
};

test("stock workspace checks reject a visible peer", linuxFiles, async (t) => {
  const root = await temporaryDirectory(t, "stock-workspace-");
  await chmod(root, 0o700);
  const content = "local edit";
  await writeFile(join(root, "USER.md"), content);
  function check(phase: "seed" | "check", workspace = root) {
    // Run the same serialized file check as the ordinary file node. Use the local
    // test UID. This control needs no cluster or assumption about the host UID.
    const input = fileProgram(workspace, process.getuid!(), {
      phase,
      content,
      own: "own",
      peer: "peer",
      marker: "own bytes",
    });
    const result = spawnSync(process.execPath, ["--input-type=module", "-"], {
      input,
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  assert.equal(check("seed"), "verified");
  assert.equal(check("check"), "verified");
  await writeFile(join(root, "USER.md"), "stale");
  assert.equal(check("check"), "USER.md");
  await writeFile(join(root, "USER.md"), content);
  // Even the right bytes must fail if another name aliases the same file.
  const alias = join(root, "alias");
  await link(join(root, "USER.md"), alias);
  assert.equal(check("check"), "USER.md");
  await rm(alias);
  await symlink(root, alias);
  assert.equal(check("check", alias), "workspace owner");
  await rm(alias);
  assert.equal(check("check"), "verified");
  await mkdir(join(root, "peer"));
  const peer = join(root, "peer", "marker");
  await writeFile(peer, "peer bytes");
  assert.equal(check("check"), "peer path");
  assert.equal(await readFile(peer, "utf8"), "peer bytes");
});

test("stock workspace receipt refuses a replaced audit path", linuxFiles, async (t) => {
  const root = await temporaryDirectory(t, "stock-receipt-");
  const dir = join(root, "private");
  await mkdir(dir, { mode: 0o700 });
  const path = join(dir, "audit");
  const { save, read } = openReceipt(t, path);
  save({ event: "intent" });
  const original = await readFile(path, "utf8");
  assert.equal(JSON.parse(original).event, "intent");
  assert.equal(read(), original);

  // An identical copy cannot stand in for the original audit trail.
  const saved = join(root, "saved");
  await rename(path, saved);
  await writeFile(path, original, { mode: 0o600 });
  assert.throws(read, /Cannot verify the workspace receipt/u);

  // Even the original file under a replacement parent must stop dispatch.
  await rename(dir, join(root, "moved"));
  await mkdir(dir, { mode: 0o700 });
  await rename(saved, path);
  assert.throws(() => save({ event: "intent" }), /Cannot verify the workspace receipt/u);
  assert.equal(await readFile(path, "utf8"), original);
  assert.equal(await readFile(join(root, "moved", "audit"), "utf8"), original);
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
    [endpoint, { host: "github.com", ports: [80] }],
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

  assert.throws(
    () => render({ ...staged, requirements: context.requirements }, stagedOptions),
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
      {
        injectionPolicies: [
          {
            bindingRef: "model",
            allowedRequests: grants.map((request) => ({
              ...request,
              presentation: { header: "authorization" },
            })),
          },
        ],
      },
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
  for (const arm of [render(context), render(await preparedHarness("direct"), selection())]) {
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

test("stock seccomp generator validates reviewed ARM64 and AMD64 baselines and architectures", async () => {
  // Ordered syscall names shared by the reviewed containerd CRI profiles (drop ALL, kernel >= 4.8).
  // See containerd/containerd contrib/seccomp/seccomp_default.go at v2.2.7, v2.2.10 and v2.3.8.
  const names = (await readFile("tests/fixtures/strands-box-runtime-default-syscalls.txt", "utf8"))
    .trim()
    .split(/\s+/u);
  const allow = (names: string[]) => ({ action: "SCMP_ACT_ALLOW", names });
  const when = (name: string, index: number, value: number, op = "SCMP_CMP_EQ") => ({
    ...allow([name]),
    args: [{ index, op, value }],
  });
  // These filters compare the raw first argument to socket(2). Both exclude 38 and 40.
  // The older rule accepts every value above 40, including values with high bits set.
  const low = [when("socket", 0, 38, "SCMP_CMP_LT"), when("socket", 0, 39)];
  const current = [...low, ...[41, 42, 43, 44, 45].map((n) => when("socket", 0, n))];
  const linux = (arch: "arm64" | "amd64", sockets: typeof current) => ({
    maskedPaths: [
      "/proc/asound",
      "/proc/acpi",
      "/proc/interrupts",
      "/proc/kcore",
      "/proc/keys",
      "/proc/latency_stats",
      "/proc/timer_list",
      "/proc/timer_stats",
      "/proc/sched_debug",
      "/proc/scsi",
      "/sys/firmware",
      "/sys/devices/virtual/powercap",
    ],
    readonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
    seccomp: {
      architectures:
        arch === "arm64"
          ? ["SCMP_ARCH_ARM", "SCMP_ARCH_AARCH64"]
          : ["SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"],
      defaultAction: "SCMP_ACT_ERRNO",
      syscalls: [
        allow(names),
        ...sockets,
        ...[0, 8, 131072, 131080, 4294967295].map((n) => when("personality", 0, n)),
        allow(["process_vm_readv", "process_vm_writev", "ptrace"]),
        allow(
          arch === "arm64"
            ? [
                "arm_fadvise64_64",
                "arm_sync_file_range",
                "sync_file_range2",
                "breakpoint",
                "cacheflush",
                "set_tls",
              ]
            : ["arch_prctl", "modify_ldt"],
        ),
        when("clone", 0, 0x7e020000, "SCMP_CMP_MASKED_EQ"),
        { action: "SCMP_ACT_ERRNO", errnoRet: 38, names: ["clone3"] },
      ],
    },
  });
  const run = (input: ReturnType<typeof linux>) =>
    spawnSync("python3", ["deploy/runtime/strands-box/profiles/seccomp.py"], {
      input: JSON.stringify(input),
      encoding: "utf8",
    });
  const additions = [
    ...[0x10000000, 0x4c020000, 0x20000000].map((n) => when("unshare", 0, n)),
    ...[0x44000, 0x5000, 0x1000, 0x7, 0xe, 0xf, 0x102a, 0x102f, 0x1027, 0x102e, 0x1026].map((n) =>
      when("mount", 3, n),
    ),
    allow(["pivot_root"]),
    when("umount2", 1, 2),
  ];
  const amd = linux("amd64", current);
  const arm = linux("arm64", current);
  const older = linux("amd64", [...low, when("socket", 0, 40, "SCMP_CMP_GT")]);
  for (const input of [arm, older, amd]) {
    const result = run(input);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      ...input.seccomp,
      syscalls: [...input.seccomp.syscalls, ...additions],
    });
  }
  const refuse = (input: ReturnType<typeof linux>, error: RegExp) => {
    const result = run(input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, error);
  };
  const unknown = structuredClone(amd);
  unknown.seccomp.architectures.push("SCMP_ARCH_PPC64LE");
  refuse(unknown, /unreviewed RuntimeDefault/u);
  const tampered = structuredClone(amd);
  tampered.seccomp.syscalls.push(allow(["mount"]));
  refuse(tampered, /unreviewed RuntimeDefault/u);
  for (const family of [38, 40, 46]) {
    refuse(linux("amd64", [...current, when("socket", 0, family)]), /unreviewed RuntimeDefault/u);
  }
  // The earlier Ubuntu rule accepts every raw socket(2) domain argument except 40.
  refuse(linux("amd64", [when("socket", 0, 40, "SCMP_CMP_NE")]), /unreviewed RuntimeDefault/u);
  for (const key of ["maskedPaths", "readonlyPaths"] as const) {
    const missing = structuredClone(amd);
    missing[key].pop();
    refuse(missing, /unreviewed containerd kernel paths/u);
  }

  // A mismatched architecture descriptor is only reachable with a misconfigured digest table.
  const script = `
import copy, hashlib, json, sys
sys.path.insert(0, "deploy/runtime/strands-box/profiles")
import seccomp

def digest(linux):
    return hashlib.sha256(json.dumps(linux["seccomp"], sort_keys=True, separators=(",", ":")).encode()).hexdigest()

arm, older, amd = json.load(sys.stdin)
assert digest(arm) == "e3ac895975aa081e0425db9a5144c6f04d916eecd29c24b2eef5af0b5fd01b12"
assert digest(older) == "78ff78a367b4eb58d9520e1e742bed04daf6ca9cd05260162b6e4d4393c99114"
assert digest(amd) == "8df67ae0ca210c03eb7b1229d80dfa78b97827fd7412302bed8c3ac713a2eaba"
for linux, wrong, native in [(arm, amd, "SCMP_ARCH_AARCH64"), (older, arm, "SCMP_ARCH_X86_64"), (amd, arm, "SCMP_ARCH_X86_64")]:
    assert seccomp.BASELINES[digest(linux)]["native"] == native
    original = copy.deepcopy(linux)
    seccomp.generate(linux)
    assert linux == original
    try:
        seccomp.generate(linux, baselines={digest(linux): seccomp.BASELINES[digest(wrong)]})
        raise AssertionError("expected architecture mismatch failure")
    except ValueError as err:
        assert str(err) == "unexpected RuntimeDefault architectures"
`;
  const result = spawnSync("python3", ["-B", "-c", script], {
    input: JSON.stringify([arm, older, amd]),
    encoding: "utf8",
  });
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

test("staged Box with repository access renders GitHub Git, PR API, gitconfig, and refresh Secret while refusing plugin bindings", async () => {
  const { staged, stagedOptions, route, deployment, sourceId, configurationId } =
    await stagedStockFixture();
  const repoSourceId = "src-github-app-1";
  const repoOptions = {
    ...stagedOptions,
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
  const ghIssueCreate = {
    ...ghPrCreate,
    requestPolicy: { ...ghPrCreate.requestPolicy, path: "/repos/acme/app/issues" },
  };
  function repositoryReads(repository: string, id: number) {
    return [`/repos/${repository}`, `/repositories/${id}`].flatMap((base) =>
      ["issues", "pulls"].map((family) => ({
        ...ghPrCreate,
        requestPolicy: {
          type: "http" as const,
          method: "GET" as const,
          path: `${base}/${family}/**`,
        },
      })),
    );
  }
  const ghReads = repositoryReads("acme/app", 42);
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
        },
      },
    ],
    injectionPolicies: [
      deployment.injectionPolicies[0]!,
      {
        bindingRef: "repository",
        allowedRequests: [
          { ...gitInfo, presentation: { header: "authorization" } },
          { ...gitUpload, presentation: { header: "authorization" } },
          { ...gitReceive, presentation: { header: "authorization" } },
          { ...ghPrCreate, presentation: { header: "authorization" } },
          { ...ghIssueCreate, presentation: { header: "authorization" } },
          ...ghReads.map((request) => ({
            ...request,
            presentation: { header: "authorization" as const },
          })),
        ],
      },
    ],
    networkAccessPolicy: {
      allowed: [
        { ...route, subject: "agent" as const },
        gitInfo,
        gitUpload,
        gitReceive,
        ghPrCreate,
        ghIssueCreate,
        ...ghReads,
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
  assert.ok(
    policy.includes(
      'context.input.method == "POST" && context.input.path == "/repos/acme/app/issues"',
    ),
  );
  for (const base of [
    "/repos/acme/app/issues",
    "/repos/acme/app/pulls",
    "/repositories/42/issues",
    "/repositories/42/pulls",
  ]) {
    assert.equal(toml.split(`"api.github.com:443${base}"`).length - 1, 1, base);
    assert.ok(
      policy.includes(
        `context.input.method == "GET" && (context.input.path == "${base}" || context.input.path like "${base}/*")`,
      ),
    );
    for (const unsafe of ["*%*", "*;*", "*//*", `${base}/*..*`, `${base}/*.+*.*`]) {
      assert.ok(policy.includes(`!(context.input.path like "${unsafe}")`));
    }
  }
  assert.ok(policy.includes('@id("admitted_tools")'));
  assert.ok(policy.includes('action == Box::Action::"shell:spawn"'));
  assert.ok(policy.includes('context.input.program_path == "/usr/bin/git"'));
  assert.ok(policy.includes('context.input.program_path == "/usr/local/bin/gh"'));
  assert.ok(policy.includes('context.input.program_path == "/usr/bin/curl"'));
  assert.ok(policy.includes('@id("oce_skills")'));
  assert.doesNotMatch(policy, /\/usr\/local\/lib\/oce\/skills/u);
  const plain = render(staged, stagedOptions);
  const init = plain.pod.initContainers!.find(
    (c) => c.name === "initialize-workspace-directories",
  )!;
  assert.doesNotMatch(boxWorkspaceProgram(init.command!), /oce\/skills/u);
  assert.doesNotMatch(plain.data["box.toml"]! + plain.data["policy.dw"]!, /oce\/skills/u);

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

  function renderRepositories(count: number, reads: boolean) {
    const repos = Array.from({ length: count }, (_, index) => ({
      repository: reads && index === 0 ? "acme/repo..one" : "acme/repo" + (index + 1),
      access: "write" as const,
    })).sort((a, b) => a.repository.localeCompare(b.repository));
    const requests = [
      ...githubRepositoryGitRequests(repos, { subject: "agent" }),
      ...(reads
        ? repos.flatMap(({ repository }, index) => repositoryReads(repository, index + 1))
        : []),
    ];
    const credentialDeployment = {
      ...repoDeployment,
      injectionPolicies: [
        repoDeployment.injectionPolicies[0]!,
        {
          bindingRef: "repository",
          allowedRequests: requests.map((request) => ({
            ...request,
            presentation: { header: "authorization" as const },
          })),
        },
      ],
      networkAccessPolicy: {
        allowed: [
          repoDeployment.networkAccessPolicy.allowed[0]!,
          ...repos.map(({ repository }) =>
            githubRepositoryMetadataRequest(repository, { subject: "agent" }),
          ),
          ...requests,
        ],
      },
    };
    return render(
      { ...repoContext, revision: { ...repoContext.revision, credentialDeployment } },
      repoOptions,
    ).data;
  }

  // Restart compares the saved policy byte for byte. Repository reads left this rendering
  // unchanged; the digest moved once, when the skills rule moved to the home path.
  const beforeReads = renderRepositories(5, false);
  assert.equal(
    createHash("sha256").update(beforeReads["policy.dw"]!).digest("hex"),
    "18377652f322a3bcfe928fba9ddd4cd86aab51f4f88c9a3f2ced249f16bf5f8c",
  );
  // All 16 repositories must keep their named and numeric families in the rendered policy.
  const full = renderRepositories(16, true);
  for (let i = 1; i <= 16; i++) {
    const slug = i === 1 ? "acme/repo..one" : `acme/repo${i}`;
    for (const prefix of [`/repos/${slug}`, `/repositories/${i}`]) {
      for (const family of ["issues", "pulls"]) {
        assert.ok(full["box.toml"]!.includes(`"api.github.com:443${prefix}/${family}"`));
        assert.ok(full["policy.dw"]!.includes(`context.input.path like "${prefix}/${family}/*"`));
      }
    }
  }

  // Frozen rules must keep the canonical repository and read-only method.
  const capabilities = {
    endpoints: repoOptions.policy.network.endpoints,
  };
  for (const [method, path] of [
    ["POST", "/repositories/42/issues/**"],
    ["HEAD", "/repositories/42/pulls/**"],
    ["HEAD", "/repos/acme/app/issues/**"],
    ["GET", "/repos/ACME/App/issues/**"],
    ["GET", "/repos/acme/app.git/pulls/**"],
    ["GET", "/repositories/042/issues/**"],
    ["GET", "/repositories/9007199254740992/issues/**"],
    ["GET", "/repositories/42/**"],
    ["GET", "/repositories/42/issuesx/**"],
    ["GET", "/repositories/42/actions/**"],
  ] as const) {
    const forged = structuredClone(repoDeployment);
    for (const request of [
      ...forged.networkAccessPolicy.allowed,
      ...forged.injectionPolicies[1]!.allowedRequests,
    ]) {
      if (request.requestPolicy?.path === "/repositories/42/issues/**") {
        Object.assign(request.requestPolicy, { method, path });
      }
    }
    assert.equal(supportsStockPolicy(forged, capabilities), false, method + " " + path);
  }
  // GitHub's pagination links for checks and statuses use the numeric repository ID.
  const checkReads = ["/repos/acme/app", "/repositories/42"].flatMap((base) =>
    ["commits", "check-runs", "check-suites"].map((family) => ({
      ...ghPrCreate,
      requestPolicy: {
        type: "http" as const,
        method: "GET" as const,
        path: `${base}/${family}/**`,
      },
    })),
  );
  const checksDeployment = structuredClone(repoDeployment);
  checksDeployment.injectionPolicies[1] = {
    ...checksDeployment.injectionPolicies[1]!,
    allowedRequests: [
      ...checksDeployment.injectionPolicies[1]!.allowedRequests,
      ...checkReads.map((request) => ({
        ...request,
        presentation: { header: "authorization" as const },
      })),
    ],
  };
  checksDeployment.networkAccessPolicy.allowed.push(...checkReads);
  assert.equal(supportsStockPolicy(checksDeployment, capabilities), true);
  const checksData = render(
    {
      ...repoContext,
      revision: { ...repoContext.revision, credentialDeployment: checksDeployment },
    },
    repoOptions,
  ).data;
  for (const { requestPolicy } of checkReads) {
    const base = requestPolicy.path.slice(0, -3);
    assert.equal(checksData["box.toml"]!.split(`"api.github.com:443${base}"`).length - 1, 1, base);
    assert.ok(
      checksData["policy.dw"]!.includes(
        `context.input.method == "GET" && (context.input.path == "${base}" || context.input.path like "${base}/*")`,
      ),
      base,
    );
  }
  const publicRead = structuredClone(repoDeployment);
  publicRead.injectionPolicies[1] = {
    ...publicRead.injectionPolicies[1]!,
    allowedRequests: publicRead.injectionPolicies[1]!.allowedRequests.filter(
      (request) => request.requestPolicy?.path !== "/repositories/42/issues/**",
    ),
  };
  assert.equal(
    supportsStockPolicy(publicRead, capabilities),
    false,
    "repository read must stay credentialed",
  );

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
        projection: { environment: "VENDOR_API_KEY" },
      },
    ],
    injectionPolicies: [
      ...repoDeployment.injectionPolicies,
      {
        bindingRef: "plugin:vendor:api-key",
        allowedRequests: [{ ...vendorRequest, presentation: { header: "authorization" } }],
      },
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
    }),
    false,
  );
});

test("a managed Box Gateway defaults to an empty bundled list without Repository access", async () => {
  const { fixture } = await stagedStockFixture();
  const document = [...fixture.objects.values()].find(
    (object) => object.kind === "ConfigMap" && object.data?.["openclaw.json"] !== undefined,
  );
  assert.ok(document);
  const { skills } = JSON.parse(document.data["openclaw.json"]);
  assert.deepEqual(skills?.allowBundled, []);
  assert.deepEqual(skills.load?.extraDirs ?? [], []);
});

test("stock-credsd never restores a superseded token across Git and draft lookups", async (t) => {
  const dir = await temporaryDirectory(t, "strands-expiry-");
  const socketPath = await credsdSocketPath(t);
  const refreshPath = join(dir, "tokens.json");
  let now = Date.parse("2026-12-01T00:00:00Z");
  const initial = { version: "seed", value: "seed-token", expiresAt: "2026-12-01T02:00:00Z" };
  const replacement = { version: "alpha", value: "short-token", expiresAt: "2026-12-01T01:00:00Z" };
  const server = await startStockCredsd({
    socketPath,
    refreshPath,
    now: () => now,
    credentials: [
      { credential: "github_git", sourceId: "repo", format: "github_basic", initial },
      { credential: "github_api", sourceId: "repo", format: "bearer", initial },
      { credential: "other", sourceId: "other", format: "bearer", initial },
    ],
  });
  t.after(() => server.close());
  const rpc = credsdClient(socketPath);
  const get = (credential: string) => rpc({ method: "credential/get", params: { credential } });
  const project = (token: typeof initial) =>
    writeFile(refreshPath, JSON.stringify({ tokens: { repo: token } }));
  const refused = async (credential: string) => {
    const reply = await get(credential);
    assert.equal(reply.result, undefined);
    assert.deepEqual(reply.error, {
      code: -32000,
      message: "Credential expired",
      data: { code: "REAUTH_REQUIRED" },
    });
  };
  const expectToken = async (credential: string, token: string, expiresAt: string) => {
    assert.deepEqual((await get(credential)).result, {
      material: { type: "access_token", token, token_type: "Bearer" },
      expires_at: credsdLease(expiresAt, now),
    });
  };

  // A same-version projection with an earlier deadline cannot displace the admitted copy.
  await project({ ...initial, expiresAt: replacement.expiresAt });
  await expectToken("github_git", "x-access-token:seed-token", initial.expiresAt);
  await project(replacement);
  await expectToken("github_git", "x-access-token:short-token", replacement.expiresAt);

  // The draft alias has never seen the replacement. Losing the projection must still close it.
  await rm(refreshPath);
  await refused("github_api");
  await project(replacement);
  // Neither alias may fall back to the unexpired seed at the exact expiry boundary.
  now = Date.parse(replacement.expiresAt);
  await refused("github_api");
  await refused("github_git");
  await expectToken("other", initial.value, initial.expiresAt);
  const next = { version: "later", value: "third-token", expiresAt: "2026-12-01T03:00:00Z" };
  await project(next);
  await expectToken("github_api", next.value, next.expiresAt);
  const extended = { ...next, expiresAt: "2026-12-01T04:00:00Z" };
  await project(extended);
  await expectToken("github_api", extended.value, extended.expiresAt);
  await project(next);
  await refused("github_git");

  // Losing the live projection or seeing a retired version cannot re-enable an old credential.
  await rm(refreshPath);
  await refused("github_git");
  await writeFile(refreshPath, "{");
  await refused("github_api");
  await writeFile(refreshPath, JSON.stringify({ tokens: { repo: { version: "incomplete" } } }));
  await refused("github_git");
  await project(initial);
  await refused("github_api");
  await project(extended);
  await expectToken("github_git", "x-access-token:third-token", extended.expiresAt);
});

test("stock-credsd checks expiry on first lookup and follows projected Secret updates", async (t) => {
  const dir = await temporaryDirectory(t, "strands-first-");
  const socketPath = await credsdSocketPath(t);
  const refreshPath = join(dir, "tokens.json");
  const initial = { version: "seed", value: "seed-token", expiresAt: "2026-12-01T02:00:00Z" };
  const fresh = { version: "different", value: "fresh-token", expiresAt: "2026-12-01T01:30:00Z" };
  // Kubernetes keeps the visible key symlink stable and switches its ..data target.
  await mkdir(join(dir, "..first"));
  await writeFile(
    join(dir, "..first", "tokens.json"),
    JSON.stringify({
      tokens: { live: fresh, expired: { ...fresh, expiresAt: "2026-12-01T00:59:59Z" } },
    }),
  );
  await symlink("..first", join(dir, "..data"));
  await symlink("..data/tokens.json", refreshPath);
  const server = await startStockCredsd({
    socketPath,
    refreshPath,
    now: () => Date.parse("2026-12-01T01:00:00Z"),
    credentials: [
      { credential: "live", sourceId: "live", format: "bearer", initial },
      { credential: "expired", sourceId: "expired", format: "bearer", initial },
    ],
  });
  t.after(() => server.close());
  const rpc = credsdClient(socketPath);
  const expectLive = async (token: typeof fresh) => {
    assert.deepEqual(
      (await rpc({ method: "credential/get", params: { credential: "live" } })).result,
      {
        material: { type: "access_token", token: token.value, token_type: "Bearer" },
        expires_at: credsdLease(token.expiresAt, Date.parse("2026-12-01T01:00:00Z")),
      },
    );
  };
  await expectLive(fresh);
  const refused = await rpc({ method: "credential/get", params: { credential: "expired" } });
  assert.equal(refused.result, undefined);
  assert.deepEqual(refused.error, {
    code: -32000,
    message: "Credential expired",
    data: { code: "REAUTH_REQUIRED" },
  });

  // Keep the first generation readable and valid so a cached path would serve stale material.
  const renewed = { version: "renewed", value: "renewed-token", expiresAt: "2026-12-01T03:00:00Z" };
  await mkdir(join(dir, "..second"));
  await writeFile(
    join(dir, "..second", "tokens.json"),
    JSON.stringify({ tokens: { live: renewed } }),
  );
  await symlink("..second", join(dir, "..data_tmp"));
  await rename(join(dir, "..data_tmp"), join(dir, "..data"));
  await expectLive(renewed);
});

test("stock-credsd serves rotating tokens over Unix socket and reloads renewals from tokens.json", async (t) => {
  const dir = await temporaryDirectory(t, "strands-credsd-");
  const socketPath = await credsdSocketPath(t);
  const refreshPath = join(dir, "tokens.json");
  let nowMs = Date.parse("2026-12-01T00:00:00.000Z");
  const initial = {
    version: "v1",
    value: "ghs_initialtoken1234567890",
    expiresAt: "2026-12-01T01:00:00.000Z",
  };
  const renewed = {
    version: "v2",
    value: "ghs_renewedtoken0987654321",
    expiresAt: "2026-12-01T02:00:00.000Z",
  };
  const server = await startStockCredsd({
    socketPath,
    refreshPath,
    now: () => nowMs,
    credentials: [
      { credential: "github_git", sourceId: "src-gh", format: "github_basic", initial },
      { credential: "github_api", sourceId: "src-gh", format: "bearer", initial },
      {
        credential: "api_0",
        sourceId: "src-stripe",
        rotating: false,
        format: "bearer",
        initial: {
          version: "v1",
          value: "sk_live_static_token_123456",
        },
      },
    ],
  });

  const rpc = credsdClient(socketPath);
  const get = (credential: string) => rpc({ method: "credential/get", params: { credential } });
  const expectToken = async (credential: string, token: string, expiresAt: string) => {
    assert.deepEqual((await get(credential)).result, {
      material: { type: "access_token", token, token_type: "Bearer" },
      expires_at: credsdLease(expiresAt, nowMs),
    });
  };
  const expired = {
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32000, message: "Credential expired", data: { code: "REAUTH_REQUIRED" } },
  };

  try {
    assert.deepEqual((await rpc({ method: "system/health" })).result, { protocol: 1 });
    assert.deepEqual((await rpc({ method: "credential/list" })).result, {
      credentials: [
        { credential: "github_git", kind: "access_token" },
        { credential: "github_api", kind: "access_token" },
        { credential: "api_0", kind: "access_token" },
      ],
    });
    const staticResult = (await get("api_0")).result as Record<string, unknown>;
    assert.deepEqual(staticResult, {
      material: {
        type: "access_token",
        token: "sk_live_static_token_123456",
        token_type: "Bearer",
      },
    });
    assert.equal(Object.hasOwn(staticResult, "expires_at"), false);
    await expectToken("github_git", `x-access-token:${initial.value}`, initial.expiresAt);
    await expectToken("github_api", initial.value, initial.expiresAt);

    // Renewed token written to tokens.json is immediately picked up for rotating credentials,
    // while static credentials ignore refreshPath and never expire.
    await writeFile(
      refreshPath,
      JSON.stringify({
        tokens: {
          "src-gh": renewed,
          "src-stripe": {
            version: "v2",
            value: "sk_live_should_never_replace_static",
            expiresAt: "2026-12-01T02:00:00.000Z",
          },
        },
      }),
    );

    // The first draft lookup after renewal must still work once the seed has expired.
    nowMs = Date.parse(initial.expiresAt) + 1;
    await expectToken("github_api", renewed.value, renewed.expiresAt);
    await expectToken("github_git", `x-access-token:${renewed.value}`, renewed.expiresAt);

    // Unknown credential returns CREDENTIAL_NOT_FOUND.
    const missing = await get("nope");
    assert.equal(
      (missing.error as { data?: { code?: string } }).data?.code,
      "CREDENTIAL_NOT_FOUND",
    );

    // Expired rotating credential returns REAUTH_REQUIRED, while static credential stays fixed.
    nowMs = Date.parse(renewed.expiresAt);
    assert.deepEqual(await get("github_git"), expired);
    assert.deepEqual(await get("github_api"), expired);
    nowMs += 1000;
    assert.deepEqual(await get("github_api"), expired);
    assert.deepEqual((await get("api_0")).result, {
      material: {
        type: "access_token",
        token: "sk_live_static_token_123456",
        token_type: "Bearer",
      },
    });

    // Static entries with expiresAt are rejected.
    await assert.rejects(
      startStockCredsd({
        socketPath: join(dir, "bad-credsd.sock"),
        refreshPath: "",
        credentials: [
          {
            credential: "api_0",
            sourceId: "src-stripe",
            rotating: false,
            format: "bearer",
            initial: {
              version: "v1",
              value: "sk_live_static_token_123456",
              expiresAt: "2026-12-01T01:00:00.000Z",
            },
          },
        ],
      }),
      /Invalid stock-credsd credential entry/u,
    );
  } finally {
    server.close();
  }
});

test("stock-credsd leases a rotating token for 30 seconds so Box asks again and gets a renewal", async (t) => {
  const dir = await temporaryDirectory(t, "strands-lease-");
  const socketPath = await credsdSocketPath(t);
  const refreshPath = join(dir, "tokens.json");
  let nowMs = Date.parse("2026-12-01T00:00:00.000Z");
  const initial = { version: "v1", value: "oauth-first", expiresAt: "2026-12-01T00:10:00.000Z" };
  const renewed = { version: "v2", value: "oauth-second", expiresAt: "2026-12-01T00:20:00.000Z" };
  const server = await startStockCredsd({
    socketPath,
    refreshPath,
    now: () => nowMs,
    credentials: [
      { credential: "api_oauth", sourceId: "src-oauth", format: "bearer", initial },
      { credential: "github_git", sourceId: "src-gh", format: "github_basic", initial },
      {
        credential: "api_static",
        sourceId: "src-static",
        rotating: false,
        format: "bearer",
        initial: { version: "v1", value: "static-key" },
      },
    ],
  });
  t.after(() => server.close());
  const rpc = credsdClient(socketPath);
  const get = (credential: string) => rpc({ method: "credential/get", params: { credential } });
  const answer = (token: string, expiresAt: string) => ({
    material: { type: "access_token", token, token_type: "Bearer" },
    expires_at: expiresAt,
  });

  // Ten minutes of real lifetime, but Box is told to ask again in 30 seconds.
  assert.deepEqual(
    (await get("api_oauth")).result,
    answer("oauth-first", "2026-12-01T00:00:30.000Z"),
  );
  assert.deepEqual(
    (await get("github_git")).result,
    answer("x-access-token:oauth-first", "2026-12-01T00:00:30.000Z"),
  );
  assert.equal(Object.hasOwn((await get("api_static")).result as object, "expires_at"), false);

  // Custody renews and the refresh file changes: the next lookup serves the new token.
  await writeFile(refreshPath, JSON.stringify({ tokens: { "src-oauth": renewed } }));
  nowMs += 24_000;
  assert.deepEqual(
    (await get("api_oauth")).result,
    answer("oauth-second", "2026-12-01T00:00:54.000Z"),
  );

  // Within the last 30 seconds the lease is the real expiry, never later.
  nowMs = Date.parse(renewed.expiresAt) - 10_000;
  assert.deepEqual((await get("api_oauth")).result, answer("oauth-second", renewed.expiresAt));

  // Once the real token has expired the daemon refuses, whatever lease it handed out before.
  nowMs = Date.parse(renewed.expiresAt);
  assert.deepEqual((await get("api_oauth")).error, {
    code: -32000,
    message: "Credential expired",
    data: { code: "REAUTH_REQUIRED" },
  });
  assert.deepEqual((await get("api_static")).result, {
    material: { type: "access_token", token: "static-key", token_type: "Bearer" },
  });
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

const admissionTenant = {
  namespaceId: "ns_00000000-0000-4000-8000-000000000001",
  namespaceName: "oce-89d99db2f971e50",
  namespaceUid: "00000000-0000-4000-8000-000000000002",
  policyVersion: "v1.36",
};
const admissionPins = {
  creatorUid: "00000000-0000-4000-8000-000000000003",
  operator: "system:serviceaccount:platform:tenant-operator",
  operatorUid: "00000000-0000-4000-8000-000000000004",
  gatewayMembership: "123456789abc",
  nodeSelectorKey: "example.org.node-restriction.kubernetes.io/stock",
  nodeSelectorValue: "yes",
};
const admissionCreator = "system:serviceaccount:kube-system:replicaset-controller";

test("stock workspace checks pin the shared Source on saved and replacement revisions", () => {
  const sourceId = "cs_" + randomUUID();
  const gateway = "routing/workspace";
  const revision = {
    sandboxDriverId: "strands-box-sandbox-stock-model-source-v1",
    harnessAuth: { method: "credential_source", sourceId },
  };
  const dedicated = {
    ...revision,
    sandboxDriverId: "strands-box-sandbox-stock-model-credential-preview-v1",
  };
  const original = workspaceChecks(admissionTenant);
  original.verifyRevision(dedicated);
  assert.throws(() => original.verifyRevision(revision), /Sandbox Driver/u);
  assert.throws(() => workspaceChecks(admissionTenant, sourceId), /Supply both/u);
  assert.throws(() => workspaceChecks(admissionTenant, undefined, gateway), /Supply both/u);
  assert.throws(() => workspaceChecks(admissionTenant, "", gateway), /Supply both/u);
  assert.throws(() => workspaceChecks(admissionTenant, sourceId, "a/b/c"), /namespace\/name/u);

  const managed = workspaceChecks(admissionTenant, sourceId, gateway);
  managed.verifyManagedAuth(revision.harnessAuth);
  managed.verifyRevision(revision);
  assert.throws(() => managed.verifyRevision(dedicated), /Sandbox Driver/u);
  for (const harnessAuth of [
    { method: "credential_source", sourceId: "cs_" + randomUUID() },
    { method: "api_key", sourceId },
    { ...revision.harnessAuth, extra: true },
    null,
  ]) {
    assert.throws(() => managed.verifyManagedAuth(harnessAuth), /shared model Source/u);
    assert.throws(
      () => managed.verifyRevision({ ...revision, harnessAuth }),
      /shared model Source/u,
    );
  }
});

test("stock workspace redeployment requires a settled Stop on the same managed Agent", () => {
  const sourceId = "cs_" + randomUUID();
  const managed = workspaceChecks(admissionTenant, sourceId, "routing/workspace");
  const agent = "agt_" + randomUUID();
  const current = { principal: "service-agent-" + agent, revision: "rev_" + randomUUID() };
  const stopped = {
    id: agent,
    namespaceId: admissionTenant.namespaceId,
    servicePrincipalId: current.principal,
    status: "active",
    desiredRuntimeState: "stopped",
    harnessAuth: { method: "credential_source", sourceId },
  };
  const settled = (state: Record<string, unknown>) => managed.stopSettled(agent, current, state);
  assert.equal(settled({ ...stopped, activeRevisionId: current.revision }), false);
  assert.equal(settled(stopped), true);
  for (const change of [
    { id: "agt_" + randomUUID() },
    { namespaceId: "ns_" + randomUUID() },
    { servicePrincipalId: "service-agent-agt_" + randomUUID() },
    { status: "deleting" },
    { desiredRuntimeState: "running" },
    { activeRevisionId: "rev_" + randomUUID() },
    { activeRevisionId: null },
  ]) {
    assert.throws(() => settled({ ...stopped, ...change }), /Unexpected Agent state/u);
  }
  const harnessAuth = { ...stopped.harnessAuth, sourceId: "cs_" + randomUUID() };
  assert.throws(() => settled({ ...stopped, harnessAuth }), /shared model Source/u);
});

test("stock workspace checks distinguish Restricted and commissioned tenants on every read", () => {
  const { namespaceId, namespaceName, namespaceUid } = admissionTenant;
  const gateway = "routing/workspace";
  const sourceId = "cs_" + randomUUID();
  const managed = workspaceChecks(admissionTenant, sourceId, gateway);
  const original = workspaceChecks(admissionTenant);
  const psa = "pod-security.kubernetes.io/";
  const labels: Record<string, string> = {
    "kubernetes.io/metadata.name": namespaceName,
    "app.kubernetes.io/managed-by": "openclaw-enterprise",
    "openclaw.dev/namespace": namespaceId,
    "openclaw.dev/gateway-namespace": namespaceId,
    "openclaw-enterprise.io/gateway": createHash("sha256")
      .update(gateway)
      .digest("hex")
      .slice(0, 12),
  };
  for (const mode of ["enforce", "audit", "warn"]) {
    labels[psa + mode] = mode === "enforce" ? "baseline" : "restricted";
    labels[psa + mode + "-version"] = "v1.36";
  }
  const metadata = {
    uid: namespaceUid,
    name: namespaceName,
    annotations: { "openclaw.dev/namespace-id": namespaceId },
    labels,
  };
  const live = { metadata, status: { phase: "Active" } };
  managed.verifyNamespace(live);
  const other = workspaceChecks(admissionTenant, sourceId, "routing/other");
  assert.throws(() => other.verifyNamespace(live), /Gateway membership/u);
  assert.throws(() => original.verifyNamespace(live), /Restricted tenant/u);
  const restricted = structuredClone(live);
  restricted.metadata.labels[psa + "enforce"] = "restricted";
  original.verifyNamespace(restricted);
  assert.throws(() => managed.verifyNamespace(restricted), /Pod Security/u);

  // Recheck the same approved binding against drift after the first observation.
  for (const key of Object.keys(labels)) {
    const changed = structuredClone(live);
    delete changed.metadata.labels[key];
    assert.throws(
      () => managed.verifyNamespace(changed),
      /Pod Security|unowned Kubernetes|without external ownership/u,
      key,
    );
  }
  assert.throws(
    () => managed.verifyNamespace({ ...live, status: { phase: "Terminating" } }),
    /lifecycle/u,
  );
  for (const change of [
    { uid: randomUUID() },
    { deletionTimestamp: new Date() },
    { annotations: { ...metadata.annotations, "openclaw.dev/namespace-lifecycle": "external" } },
  ]) {
    assert.throws(
      () => managed.verifyNamespace({ ...live, metadata: { ...metadata, ...change } }),
      /Stock tenant identity/u,
    );
  }
});

test("stock tenant admission requires one explicit managed identity, version and operator registration", () => {
  const script = join(process.cwd(), "deploy/runtime/strands-box/admission/render.ts");
  const run = (tenant?: object, pins?: object, set?: string) => {
    const env = { ...process.env };
    delete env.OCE_STOCK_TENANT_ADMISSION;
    delete env.OCE_STOCK_ADMISSION_PINS;
    if (set === undefined) {
      delete env.OCE_STOCK_ADMISSION_SET;
    } else {
      env.OCE_STOCK_ADMISSION_SET = set;
    }
    if (tenant !== undefined) {
      env.OCE_STOCK_TENANT_ADMISSION = JSON.stringify(tenant);
    }
    if (pins !== undefined) {
      env.OCE_STOCK_ADMISSION_PINS = JSON.stringify(pins);
    }
    return spawnSync(
      process.execPath,
      [
        script,
        admissionTenant.namespaceName,
        `example.io/stock@sha256:${"a".repeat(64)}`,
        admissionCreator,
      ],
      { encoding: "utf8", env },
    );
  };
  // Exact bytes produced for these inputs by the original class-exemption renderer.
  const legacy = run();
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(
    createHash("sha256").update(legacy.stdout).digest("hex"),
    "99573242dde071f197482f22c9efd6149f176e71dd849d1f448d3d7512d6dcd3",
  );
  const bound = run(admissionTenant, admissionPins);
  assert.equal(bound.status, 0, bound.stderr);
  const items = JSON.parse(bound.stdout).items as Array<{
    kind: string;
    metadata: { name: string };
    spec: { policyName?: string; validationActions?: string[] };
  }>;
  const policies = items
    .filter((o) => o.kind === "ValidatingAdmissionPolicy")
    .map((o) => o.metadata.name);
  assert.deepEqual(policies, [
    "oce-strands-box",
    "oce-strands-box-scheduling",
    "oce-strands-box-tenant",
  ]);
  assert.deepEqual(
    items
      .filter((o) => o.kind === "ValidatingAdmissionPolicyBinding")
      .map((o) => [o.spec.policyName, o.spec.validationActions]),
    policies.map((name) => [name, ["Deny"]]),
  );
  // The reserve must guard the same RuntimeClass with the same CEL and Deny bindings.
  const reserve = run(admissionTenant, admissionPins, "reserve");
  assert.equal(reserve.status, 0, reserve.stderr);
  const expected = JSON.parse(bound.stdout) as { items: typeof items };
  for (const item of expected.items) {
    item.metadata.name += "-reserve";
    if (item.kind === "ValidatingAdmissionPolicyBinding") {
      item.spec.policyName = item.metadata.name;
    }
  }
  assert.deepEqual(JSON.parse(reserve.stdout), expected);

  for (const [tenant, pins, set] of [
    [undefined, undefined, "reserve"],
    [admissionTenant, undefined, "reserve"],
    [admissionTenant, admissionPins, ""],
    [admissionTenant, admissionPins, "primary"],
    [admissionTenant, admissionPins, "both"],
    [admissionTenant, admissionPins, "reserve "],
    [admissionTenant, undefined],
    [undefined, admissionPins],
    [{ ...admissionTenant, namespaceId: "ns_00000000-0000-4000-8000-000000000099" }, admissionPins],
    [{ ...admissionTenant, namespaceName: "another" }, admissionPins],
    [{ ...admissionTenant, namespaceUid: "" }, admissionPins],
    [{ ...admissionTenant, policyVersion: "latest" }, admissionPins],
    [{ ...admissionTenant, extra: true }, admissionPins],
    [admissionTenant, { ...admissionPins, operatorUid: "" }],
    [admissionTenant, { ...admissionPins, operator: admissionCreator }],
    [admissionTenant, { ...admissionPins, nodeSelectorKey: "unprotected.example/pool" }],
    [admissionTenant, { ...admissionPins, gatewayMembership: "" }],
  ] as const) {
    const refused = run(tenant, pins, set);
    assert.notEqual(refused.status, 0);
    assert.equal(refused.stdout, "");
  }
});

// Model only the API defaults and omitted zero values relevant to these Pods.
function defaultAdmittedPod(pod: V1Pod) {
  pod.metadata!.name = "stock-check-l69gh";
  pod.spec!.dnsPolicy = "ClusterFirst";
  for (const c of [...(pod.spec!.initContainers ?? []), ...pod.spec!.containers]) {
    for (const e of c.env ?? []) {
      if (e.valueFrom?.fieldRef) {
        e.valueFrom.fieldRef.apiVersion = "v1";
      }
    }
    for (const mount of c.volumeMounts ?? []) {
      if (mount.readOnly === false) {
        delete mount.readOnly;
      }
    }
  }
  for (const v of pod.spec!.volumes ?? []) {
    const source = v.configMap ?? v.secret ?? v.projected;
    if (source) {
      source.defaultMode ??= 0o644;
    }
    if (v.emptyDir?.medium === "") {
      delete v.emptyDir.medium;
    }
    if (v.persistentVolumeClaim?.readOnly === false) {
      delete v.persistentVolumeClaim.readOnly;
    }
  }
}

test("stock admission checker requires the API's exact denial and rejects ambiguous evidence", async (t) => {
  // Only the operator transport is simulated. These responses test the checker's
  // evidence parser, never the Kubernetes policy, authorization or PSA.
  const { deployment } = render(await preparedHarness());
  deployment.metadata!.namespace = admissionTenant.namespaceName;
  // These explicit defaults disappear when the API serializes its response.
  const volumes = deployment.spec!.template.spec!.volumes!;
  volumes.find((v) => v.name === "private-home")!.emptyDir!.medium = "";
  volumes.find((v) => v.persistentVolumeClaim)!.persistentVolumeClaim!.readOnly = false;
  const dir = await temporaryDirectory(t, "stock-status-");
  const socket = join(dir, "api.sock");
  const expected =
    "ValidatingAdmissionPolicy 'oce-strands-box' with binding 'oce-strands-box' denied request: Box requires the approved tenant, Pod creator and image";
  const reserve = expected.replaceAll("'oce-strands-box'", "'oce-strands-box-reserve'");
  const tenantRule = "Exact active managed tenant and pinned v1.36 PSA labels required";
  const reserveTenant = reserve.replace(
    "Box requires the approved tenant, Pod creator and image",
    tenantRule,
  );
  let hostVolumeStatus: { code: number; reason: string; message: string } | undefined;
  let denials: readonly (string | null)[] = [];
  let changeAdmitted: ((pod: V1Pod) => void) | undefined;
  const identities: [string | undefined, string | undefined][] = [];
  let statusChange: { code?: number; details?: { causes: readonly { message: string }[] } } = {};
  let requests = 0;
  const auditId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  let fault: { request: number; header?: string | string[]; trailer?: string } | undefined;
  const server = createServer(async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/version") {
      return void res.end(JSON.stringify({ gitVersion: "v1.36.1-eks-fixture" }));
    }
    if (req.url === `/api/v1/namespaces/${admissionTenant.namespaceName}`) {
      return void res.end(
        JSON.stringify({
          apiVersion: "v1",
          kind: "Namespace",
          metadata: {
            name: admissionTenant.namespaceName,
            uid: admissionTenant.namespaceUid,
            labels: {
              "app.kubernetes.io/managed-by": "openclaw-enterprise",
              "openclaw.dev/namespace": admissionTenant.namespaceId,
              "openclaw.dev/gateway-namespace": admissionTenant.namespaceId,
              "openclaw-enterprise.io/gateway": admissionPins.gatewayMembership,
              "pod-security.kubernetes.io/enforce": "baseline",
              "pod-security.kubernetes.io/enforce-version": "v1.36",
              "pod-security.kubernetes.io/audit": "restricted",
              "pod-security.kubernetes.io/audit-version": "v1.36",
              "pod-security.kubernetes.io/warn": "restricted",
              "pod-security.kubernetes.io/warn-version": "v1.36",
            },
            annotations: {
              "openclaw.dev/namespace-id": admissionTenant.namespaceId,
            },
          },
          status: { phase: "Active" },
        }),
      );
    }
    requests++;
    assert.equal(req.method, "POST");
    const header = fault?.request === requests ? fault.header : auditId(requests);
    if (header !== undefined) {
      res.setHeader("Audit-ID", header);
    }
    if (fault?.request === requests && fault.trailer) {
      res.setHeader("Transfer-Encoding", "chunked");
      // Put the duplicate beyond Node's default field count but within its byte limit.
      res.setHeader("Trailer", "X, Audit-ID");
      res.addTrailers({ X: Array<string>(2100).fill("a"), "Audit-ID": fault.trailer });
    }
    const namespace = requests === 3 ? "other-check-tenant" : admissionTenant.namespaceName;
    assert.equal(req.url, `/api/v1/namespaces/${namespace}/pods?dryRun=All&fieldValidation=Strict`);
    const user = req.headers["impersonate-user"];
    const uid = req.headers["impersonate-uid"];
    assert.ok(!Array.isArray(user) && !Array.isArray(uid));
    identities.push([user, uid]);
    const pod = JSON.parse(await text(req)) as V1Pod;
    if (requests === 1 || denials[requests - 2] === null) {
      if (requests === 1) {
        assert.deepEqual([user, uid], [admissionCreator, admissionPins.creatorUid]);
      }
      defaultAdmittedPod(pod);
      changeAdmitted?.(pod);
      res.statusCode = 201;
      res.end(JSON.stringify(pod));
    } else {
      if (hostVolumeStatus && pod.spec!.volumes?.some((v) => v.hostPath)) {
        assert.equal(pod.metadata!.generateName, "stock-check-");
        res.statusCode = hostVolumeStatus.code;
        return void res.end(
          JSON.stringify({ kind: "Status", status: "Failure", ...hostVolumeStatus }),
        );
      }
      res.statusCode = 422;
      res.end(
        JSON.stringify({
          kind: "Status",
          status: "Failure",
          reason: "Invalid",
          code: 422,
          message: denials[requests - 2] ?? "User may not create pods",
          ...statusChange,
        }),
      );
    }
  });
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(socket, resolve),
  );
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const script = join(process.cwd(), "deploy/runtime/strands-box/admission/check.ts");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OCE_STOCK_TENANT_ADMISSION: JSON.stringify(admissionTenant),
    OCE_STOCK_ADMISSION_PINS: JSON.stringify(admissionPins),
    OCE_STOCK_CHECK_SOCKET: socket,
    OCE_STOCK_CHECK_FOREIGN_TENANT: "other-check-tenant",
  };
  async function runProbe(input = deployment, pins: object = admissionPins) {
    requests = 0;
    identities.length = 0;
    const child = spawn(process.execPath, [script, admissionCreator], {
      env: { ...env, OCE_STOCK_ADMISSION_PINS: JSON.stringify(pins) },
      timeout: 10000,
    });
    const exited = new Promise<number | null>((resolve, reject) =>
      child.once("error", reject).once("close", resolve),
    );
    const stdout = text(child.stdout);
    const stderr = text(child.stderr);
    child.stdin.end(JSON.stringify(input));
    return { code: await exited, stdout: await stdout, stderr: await stderr };
  }
  for (const pins of [
    { ...admissionPins, operatorUid: undefined },
    { ...admissionPins, operatorUid: admissionPins.creatorUid },
    { ...admissionPins, nodeSelectorKey: "unprotected.example/pool" },
    { ...admissionPins, nodeSelectorKey: "..node-restriction.kubernetes.io/stock" },
  ]) {
    const result = await runProbe(deployment, pins);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /distinct creator and operator UIDs/u);
    assert.equal(requests, 0);
  }
  const badStdin = spawnSync(process.execPath, [script, admissionCreator], {
    env,
    input: "{invalid-secret-token",
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(badStdin.status, 1);
  assert.doesNotMatch(badStdin.stderr, /invalid-secret-token/u);

  fault = { request: 1 };
  const missing = await runProbe();
  assert.equal(requests, 1, "a missing Audit-ID must stop the next request");
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /expected a unique Audit-ID/u);
  assert.equal(missing.stdout, "");
  fault = undefined;

  const { staged, stagedOptions } = await stagedStockFixture();
  const held = render(staged, stagedOptions).deployment;
  held.metadata!.namespace = admissionTenant.namespaceName;
  const spec = held.spec!.template.spec!;
  // Model the optional refresh projection used by rotating staged credentials.
  spec.volumes!.push({
    name: "stock-refresh",
    secret: {
      secretName: "box-refresh",
      optional: true,
      defaultMode: 0o440,
      items: [{ key: "tokens.json", path: "tokens.json" }],
    },
  });
  spec.containers[1]!.volumeMounts!.push({
    name: "stock-refresh",
    mountPath: "/run/strands-refresh",
    readOnly: true,
  });
  for (const [input, change] of [
    [
      deployment,
      (p) => {
        p.spec!.containers[1]!.env![0]!.valueFrom!.secretKeyRef!.name = "other-private-name";
      },
    ],
    [
      deployment,
      (p) => {
        // An invalid API response must not expose the raw mount in an exception.
        Object.assign(p.spec!.containers[0]!, { volumeMounts: ["other-private-name"] });
      },
    ],
    [
      held,
      (p) => {
        p.spec!.containers[1]!.env![0]!.valueFrom!.fieldRef!.fieldPath = "metadata.name";
      },
    ],
    [
      held,
      (p) => {
        p.spec!.volumes!.find((v) => v.name === "stock-material")!.secret!.secretName =
          "other-private-name";
      },
    ],
    [
      held,
      (p) => {
        p.spec!.volumes!.find((v) => v.name === "stock-release")!.configMap!.name =
          "other-private-name";
      },
    ],
    [
      held,
      (p) => {
        p.spec!.volumes!.find((v) => v.name === "stock-refresh")!.secret!.items![0]!.key =
          "other-private-name";
      },
    ],
    [
      held,
      (p) => {
        p.spec!.containers[0]!.volumeMounts!.push({
          name: "stock-material",
          mountPath: "/other-private-name",
        });
      },
    ],
  ] satisfies [V1Deployment, (p: V1Pod) => void][]) {
    changeAdmitted = change;
    const result = await runProbe(input);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /admitted Pod credential references or mounts changed/u);
    assert.doesNotMatch(result.stderr, /other-private-name/u);
    assert.equal(result.stdout, "");
    assert.equal(requests, 1);
  }
  // The first CREATE must keep the listener key on its own memory volume.
  changeAdmitted = (p) => {
    const listener = p.spec!.volumes!.find((v) => v.name === "listener-identity")!;
    assert.equal(listener.emptyDir!.medium, "Memory");
    delete listener.emptyDir;
    listener.persistentVolumeClaim = { claimName: "other-private-name" };
  };
  const redirectedListener = await runProbe();
  assert.equal(redirectedListener.code, 1);
  assert.match(
    redirectedListener.stderr,
    /rendered Agent: admitted Pod credential references or mounts changed/u,
  );
  assert.doesNotMatch(redirectedListener.stderr, /other-private-name/u);
  assert.equal(redirectedListener.stdout, "");
  assert.equal(requests, 1);
  changeAdmitted = undefined;
  // A defaulted staged Pod must pass the positive check and reach the first denial.
  const stagedResult = await runProbe(held);
  assert.equal(requests, 2);
  assert.match(stagedResult.stdout, /rendered Agent approved/u);
  assert.match(stagedResult.stderr, /wrong creator: no exact admission denial/u);
  for (const [set, bound] of [
    ["both", false],
    ["reserve", false],
    ["both ", true],
    ["primary", true],
  ] as const) {
    const invalid: NodeJS.ProcessEnv = { ...env, OCE_STOCK_ADMISSION_SET: set };
    if (!bound) {
      delete invalid.OCE_STOCK_TENANT_ADMISSION;
      delete invalid.OCE_STOCK_ADMISSION_PINS;
    }
    const refused = spawnSync(process.execPath, [script, admissionCreator], {
      env: invalid,
      input: JSON.stringify(deployment),
      encoding: "utf8",
      timeout: 10000,
    });
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /OCE_STOCK_ADMISSION_SET/u);
  }
  for (const [message, matched, set, status] of [
    [[`pods "stock-check-abcde" is forbidden: ${expected}`, reserveTenant, expected], true, "both"],
    [reserve, false, "both", { code: 403 }],
    [expected, false, "both", { details: { causes: [{ message: "failed expression" }] } }],
    [reserve, true, "both"],
    [
      expected.replace("binding 'oce-strands-box'", "binding 'oce-strands-box-reserve'"),
      false,
      "both",
    ],
    [
      reserve.replace("binding 'oce-strands-box-reserve'", "binding 'oce-strands-box'"),
      false,
      "both",
    ],
    [`admission webhook "foreign" denied the request: ${expected}`, false, "both"],
    [`pods "stock-check-abcde" is forbidden: ${reserve}: ${expected}`, false, "both"],
    [reserveTenant, false, "both"],
    [
      reserve.replaceAll("oce-strands-box-reserve", "oce-strands-box-tenant-reserve"),
      false,
      "both",
    ],
    [reserve, true, "reserve"],
    [expected, false, "reserve"],
    [
      reserve.replace("binding 'oce-strands-box-reserve'", "binding 'oce-strands-box'"),
      false,
      "reserve",
    ],
    [reserve, false],
    ["User may not create pods", false],
    [
      expected.replace("with binding 'oce-strands-box'", "with binding 'oce-strands-box-backup'"),
      false,
    ],
    [expected.replace("denied request:", "failed to evaluate:"), false],
    [expected + " (different rule)", false],
    [expected, true],
  ] as const) {
    denials = typeof message === "string" ? [message] : message;
    statusChange = status ?? {};
    if (set === undefined) {
      delete env.OCE_STOCK_ADMISSION_SET;
    } else {
      env.OCE_STOCK_ADMISSION_SET = set;
    }
    // No matching evidence is supplied after the last scripted denial.
    const { code, stdout: output, stderr } = await runProbe();
    assert.equal(code, 1);
    assert.equal(output.includes("wrong creator denied"), matched, stderr);
    if (denials.length > 1) {
      assert.ok(output.includes(`wrong creator denied (HTTP 422, Invalid, ${expected})`));
      assert.ok(output.includes(`wrong tenant denied (HTTP 422, Invalid, ${reserveTenant})`));
      assert.ok(output.includes(`wrong image denied (HTTP 422, Invalid, ${expected})`));
    }
    assert.equal(requests, matched ? 2 + denials.length : 2);
  }
  // Drive the real checker through the preceding VAP controls to the native PSA probe.
  const vap = (rule: string) =>
    expected.replace("Box requires the approved tenant, Pod creator and image", rule);
  const profiles = vap("Only the approved Box workload may unmask procfs");
  const unprivileged = vap("Box requires unprivileged containers");
  const launcher = vap("Box requires the stock launcher and exactly one delivery mode");
  denials = [
    expected,
    vap(tenantRule),
    expected,
    launcher,
    unprivileged,
    launcher,
    vap("Volumes must leave the Box executable and system files intact"),
    profiles,
    profiles,
    profiles,
    unprivileged,
  ];
  delete env.OCE_STOCK_ADMISSION_SET;
  statusChange = {};
  // Native message observed from Kubernetes v1.36.1 for the added volume.
  const native =
    'pods "stock-check-l69gh" is forbidden: violates PodSecurity "baseline:v1.36": hostPath volumes (volume "extra")';
  for (const [message, code, reason, matched] of [
    [native, 403, "Forbidden", true],
    [
      native.replace("violates", 'admission webhook "foreign" denied the request: violates'),
      403,
      "Forbidden",
      false,
    ],
    [native.replace(' (volume "extra")', ""), 403, "Forbidden", false],
    [native.replace('"extra"', '"other"'), 403, "Forbidden", false],
    [native + ", privileged", 403, "Forbidden", false],
    [native + "\n", 403, "Forbidden", false],
    [native.replace("stock-check-l69gh", "other-l69gh"), 403, "Forbidden", false],
    [native, 422, "Invalid", false],
  ] as const) {
    hostVolumeStatus = { message, code, reason };
    const result = await runProbe();
    assert.equal(result.code, 1);
    const failedProbe = matched ? "ordinary tenant enforcement" : "host volume";
    assert.ok(result.stderr.includes(failedProbe + ": no exact admission denial"));
    assert.equal(result.stdout.includes("host volume denied"), matched);
  }
  // Continue through both ordinary positives to the wrong-UID placement control.
  const isolation = vap(
    "Ordinary Pods must use approved Linux isolation and RuntimeDefault profiles",
  );
  const privilege = vap(
    "Ordinary Pods must drop capabilities, deny escalation and keep proc masks",
  );
  const placement = vap(
    "Stock creation requires live Baseline, the pinned creator and the protected node pool",
  );
  hostVolumeStatus = { message: native, code: 403, reason: "Forbidden" };
  denials = [
    ...denials,
    "",
    isolation,
    null,
    null,
    ...Array<string>(6).fill(privilege),
    isolation,
    vap("Ordinary Pods must run as non-root"),
    vap("Ordinary Pods require restricted volumes"),
    ...Array<string>(6).fill(isolation),
    vap("No legacy security profile annotations"),
    placement,
    placement,
    null,
  ];
  // Only redirect the file node's backing claim on the final successful CREATE.
  changeAdmitted = (p) => {
    if (requests === denials.length + 1) {
      const node = p.spec!.initContainers!.find((c) => c.name === "workspace-node")!;
      const state = node.volumeMounts!.find((m) => m.mountPath === "/home/node/.openclaw-node")!;
      const volume = p.spec!.volumes!.find((v) => v.name === state.name)!;
      volume.persistentVolumeClaim!.claimName = "other-private-name";
    }
  };
  const redirectedState = await runProbe();
  assert.equal(requests, denials.length + 1);
  assert.match(redirectedState.stdout, /wrong node pool denied/u);
  assert.equal(redirectedState.code, 1, "final CREATE must reject the redirected file-node claim");
  assert.match(
    redirectedState.stderr,
    /rendered Agent after refusals: admitted Pod credential references or mounts changed/u,
  );
  assert.doesNotMatch(redirectedState.stderr, /other-private-name/u);

  changeAdmitted = undefined;
  const result = await runProbe();
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /wrong creator UID denied/u);
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(lines.length, denials.length + 1);
  for (const [i, line] of lines.entries()) {
    assert.ok(line.endsWith(` Audit-ID=${auditId(i + 1)}`), line);
  }
  assert.equal(lines[0], `rendered Agent approved (HTTP 201) Audit-ID=${auditId(1)}`);
  assert.equal(
    lines[1],
    `wrong creator denied (HTTP 422, Invalid, ${expected}) Audit-ID=${auditId(2)}`,
  );
  assert.match(result.stdout, /^host volume denied \(HTTP 403, Forbidden, .*\) Audit-ID=/mu);
  assert.deepEqual(identities[1], [undefined, undefined]);
  // The second ordinary positive runs as the unimpersonated operator.
  assert.deepEqual(identities[denials.indexOf(null) + 2], [undefined, undefined]);
  assert.deepEqual(identities.slice(-3), [
    [admissionCreator, admissionPins.operatorUid],
    [admissionCreator, admissionPins.creatorUid],
    [admissionCreator, admissionPins.creatorUid],
  ]);

  // Even a correct admission decision needs its own unambiguous audit event.
  for (const invalid of [
    { request: 2, header: "private-header" },
    { request: 2, header: "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA" },
    { request: 2, header: [auditId(2), auditId(2)] },
    { request: 2, header: auditId(2), trailer: auditId(2) },
    { request: 3, header: auditId(1) },
  ]) {
    fault = invalid;
    const refused = await runProbe();
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /expected a unique Audit-ID/u);
    assert.doesNotMatch(refused.stderr, /private-header/u);
    assert.equal(requests, invalid.request);
    assert.deepEqual(refused.stdout.split("\n"), [...lines.slice(0, invalid.request - 1), ""]);
  }
});

test("admission policy renderer restricts stock-refresh Secret exclusively to staged box-workload", () => {
  const script = join(process.cwd(), "deploy/runtime/strands-box/admission/render.ts");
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

test("admission check fails fast on TTY or empty stdin and runs checks for a piped manifest", async (t) => {
  const script = join(process.cwd(), "deploy/runtime/strands-box/admission/check.ts");

  for (const input of ["", "   \n"]) {
    const empty = spawnSync(process.execPath, [script], { input, encoding: "utf8" });
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /empty input/u);
    assert.match(empty.stderr, /Usage:/u);
  }

  const tty = await new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--import",
        "data:text/javascript,Object.defineProperty(process.stdin,'isTTY',{value:true})",
        script,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("check.ts hung when stdin was a TTY"));
    }, 5000);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stderr });
    });
  });
  assert.equal(tty.status, 1);
  assert.match(tty.stderr, /TTY/u);
  assert.match(tty.stderr, /Usage:/u);

  const binDir = await temporaryDirectory(t, "strands-admission-check-");
  const logPath = join(binDir, "kubectl-calls.jsonl");
  const kubectlPath = join(binDir, "kubectl");
  await writeFile(
    kubectlPath,
    `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const pod = JSON.parse(readFileSync(0, "utf8"));
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, namespace: pod.metadata.namespace, kind: pod.kind }) + "\\n");
if (!pod.spec.runtimeClassName) {
  process.stderr.write('Error from server (Forbidden): violates PodSecurity "restricted:latest"\\n');
  process.exit(1);
}
const isApproved =
  args[0] === "--as" &&
  pod.metadata.namespace !== "default" &&
  pod.spec.containers[1].image !== "invalid.example/unapproved:latest" &&
  pod.spec.containers[1].command[0] !== "/bin/true" &&
  !pod.spec.containers[1].lifecycle &&
  !pod.spec.containers[1].env.some((entry) => entry.name === "UNEXPECTED") &&
  pod.spec.containers[1].volumeMounts[0].mountPath !== "/opt/oce" &&
  Boolean(pod.spec.containers[1].securityContext.appArmorProfile) &&
  pod.spec.containers[1].securityContext.seccompProfile?.type !== "RuntimeDefault" &&
  pod.spec.containers[0].securityContext.procMount !== "Unmasked" &&
  !pod.spec.initContainers[0].securityContext.capabilities.add &&
  !pod.spec.volumes.some((volume) => volume.hostPath);
if (isApproved) {
  process.exit(0);
}
process.stderr.write("Error from server (Forbidden): ValidatingAdmissionPolicy 'oce-strands-box' denied request\\n");
process.exit(1);
`,
    "utf8",
  );
  await chmod(kubectlPath, 0o755);

  const context = await preparedHarness();
  const { deployment } = render(context);
  const customController = "system:serviceaccount:kube-system:custom-replicaset";
  // kubectl may not have produced the manifest when the checker first reads its pipe.
  const piped = await new Promise<{ stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [script, customController], {
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      },
      timeout: 10_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.stdin.write(" ");
    const timer = setTimeout(() => child.stdin.end(JSON.stringify(deployment)), 250);
    child.on("close", (status) => {
      clearTimeout(timer);
      if (status === 0) {
        resolve({ stdout });
      } else {
        reject(new Error(`check.ts exited with ${status}: ${stderr}`));
      }
    });
  });
  assert.match(piped.stdout, /^rendered Agent approved$/mu);
  assert.match(piped.stdout, /^wrong creator denied$/mu);
  assert.match(piped.stdout, /^ordinary tenant enforcement denied$/mu);
  const calls = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { args: string[]; namespace: string; kind: string });
  assert.equal(calls.length, 14);
  assert.deepEqual(calls[0], {
    args: ["--as", customController, "create", "--dry-run=server", "-f", "-"],
    namespace: deployment.metadata?.namespace,
    kind: "Pod",
  });
  assert.deepEqual(calls[1]?.args, ["create", "--dry-run=server", "-f", "-"]);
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
    const document = JSON.parse(gatewayDocument.data["openclaw.json"]);
    // Adding a default here would change the immutable document of existing dedicated-key revisions.
    assert.equal(document.skills?.allowBundled, undefined);
    const { codex } = document.plugins.entries;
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

    const receiver = render(
      (await preparedHarnessFixture(raw, driver, { delivery: "direct" })).context,
      selection(),
    );
    assert.match(receiver.data["box.toml"]!, /container-agent = true/u);
  }
});

test("staged Box routes static and rotating direct APIs via credsd://, permits /usr/bin/curl only with direct bindings, and refuses prefix overlaps", async () => {
  const { staged, stagedOptions, route, deployment, sourceId, configurationId } =
    await stagedStockFixture();
  const apiOptions = {
    ...stagedOptions,
    policy: {
      ...stagedOptions.policy,
      network: {
        endpoints: [
          { host: "api.openai.com", ports: [443] },
          { host: "api.stripe.com", ports: [443] },
          { host: "api.linear.app", ports: [443] },
        ],
      },
    },
  };
  assert.deepEqual(validateConfiguration(apiOptions), []);
  assert.equal(validStockConfiguration(apiOptions), true);

  // Only managed delivery may configure additional endpoints.
  assert.throws(
    () =>
      new StrandsBoxSandboxDriver(apiOptions, {
        id: "stock",
        authentication: { mode: "inCluster" },
        routing: gatewayRouting,
        dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
      }),
    /dedicated-key/,
  );
  for (const invalidEndpoint of [
    { host: "10.0.0.10", ports: [443] },
    { host: "127.0.0.1", ports: [443] },
    { host: "*.stripe.com", ports: [443] },
    { host: "api.stripe.com", ports: [8443] },
  ]) {
    assert.notEqual(
      validateConfiguration({
        ...apiOptions,
        policy: {
          network: { endpoints: [{ host: "api.openai.com", ports: [443] }, invalidEndpoint] },
        },
      }).length,
      0,
    );
  }

  // Model-only revisions do NOT admit /usr/bin/curl even when extra endpoints are configured.
  const modelOnlyRendered = render(staged, apiOptions);
  assert.equal(modelOnlyRendered.data["box.toml"]!.includes('"/usr/bin/curl"'), false);
  assert.equal(modelOnlyRendered.data["policy.dw"]!.includes('"/usr/bin/curl"'), false);
  assert.equal(modelOnlyRendered.data["policy.dw"]!.includes('@id("admitted_tools")'), false);

  const namespaceId = staged.revision.namespaceId;
  const staticDirectId = "cs_direct_static_1";
  const oauthDirectId = "cs_direct_oauth_1";
  const stripeGet = {
    subject: "agent" as const,
    host: "api.stripe.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/charges/**" },
  };
  const stripePost = {
    subject: "agent" as const,
    host: "api.stripe.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST" as const, path: "/v1/charges" },
  };
  const linearPost = {
    subject: "agent" as const,
    host: "api.linear.app",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST" as const, path: "/graphql" },
  };
  const authorization = { header: "authorization" as const };
  const staticDirectBinding = {
    bindingRef: `credential_source:${staticDirectId}`,
    sourceRef: { kind: "credential_source" as const, namespaceId, id: staticDirectId },
    consumer: { kind: "credential_source" as const, sourceId: staticDirectId },
    projection: { environment: "STRIPE_API_KEY" },
  };
  const oauthDirectBinding = {
    bindingRef: `credential_source:${oauthDirectId}`,
    sourceRef: { kind: "credential_source" as const, namespaceId, id: oauthDirectId },
    consumer: { kind: "credential_source" as const, sourceId: oauthDirectId },
    projection: { environment: "LINEAR_TOKEN" },
  };

  assert.equal(staged.revision.harnessAuth?.method, "credential_source");
  const tokenServiceInstanceId = staged.revision.harnessAuth.tokenServiceInstanceId!;

  // Static-only direct Source: renders credsd://api_0 + secret.type = "token" + secret.env,
  // enables secret-sources = true, grants /usr/bin/curl without git/gh, and mounts NO stock-refresh Secret.
  const staticOnlyDeployment = {
    ...deployment,
    bindings: [deployment.bindings[0]!, staticDirectBinding],
    injectionPolicies: [
      deployment.injectionPolicies[0]!,
      {
        bindingRef: staticDirectBinding.bindingRef,
        allowedRequests: [
          { ...stripeGet, presentation: authorization },
          { ...stripePost, presentation: authorization },
        ],
      },
    ],
    networkAccessPolicy: {
      allowed: [{ ...route, subject: "agent" as const }, stripeGet, stripePost],
    },
  };
  const staticOnlyContext: Context = {
    ...staged,
    revision: {
      ...staged.revision,
      credentialDeployment: staticOnlyDeployment,
      credentialSources: [
        { sourceId, sourceType: "static", tokenServiceInstanceId },
        {
          sourceId: staticDirectId,
          sourceType: "static",
          tokenServiceInstanceId,
          connectionTemplate: { id: "tpl_stripe", version: 1 },
        },
      ],
    },
    requirements: {
      ...staged.requirements,
      environment: [
        ...staged.requirements.environment,
        { name: "STRIPE_API_KEY", value: "should-be-stripped" },
      ],
    },
  };
  const staticRendered = render(staticOnlyContext, apiOptions);
  const staticToml = staticRendered.data["box.toml"]!;
  const staticPolicy = staticRendered.data["policy.dw"]!;
  assert.ok(staticToml.includes("[experimental-features]\nsecret-sources = true\n"));
  assert.ok(staticToml.includes("[egress.api_0]"));
  assert.ok(staticToml.includes('destinations = ["api.stripe.com:443/v1/charges"]'));
  assert.ok(staticToml.includes('secret.ref = "credsd://api_0"'));
  assert.ok(staticToml.includes('secret.type = "token"'));
  assert.ok(staticToml.includes('secret.env = "STRIPE_API_KEY"'));
  assert.ok(staticToml.includes('"/usr/bin/curl"'));
  assert.equal(staticToml.includes('"/usr/bin/git"'), false);
  assert.equal(staticToml.includes('"/usr/local/bin/gh"'), false);
  assert.ok(staticPolicy.includes('@id("admitted_tools")'));
  assert.ok(staticPolicy.includes('context.input.program_path == "/usr/bin/curl"'));
  assert.equal(staticPolicy.includes('"/usr/bin/git"'), false);
  // The request permit pins host, port, interception, method and path of every direct operation.
  const requestRules = staticPolicy
    .split("@id")
    .filter((rule) => rule.includes('Box::Action::"http:request"'));
  const stripeRules = requestRules.filter((rule) =>
    rule.includes('context.input.host == "api.stripe.com"'),
  );
  assert.equal(stripeRules.length, 1);
  assert.ok(
    stripeRules[0]!.includes(
      'when { context.input.host == "api.stripe.com" && context.input.port == 443 && context.input.intercepted && (' +
        '(context.input.method == "GET" && (context.input.path == "/v1/charges" || context.input.path like "/v1/charges/*")) || ' +
        '(context.input.method == "POST" && context.input.path == "/v1/charges")) };',
    ),
    stripeRules[0]!,
  );
  assert.ok(requestRules.length >= 2);
  assert.ok(requestRules.every((rule) => rule.includes(" && context.input.intercepted && ")));
  assert.equal(/context\.input\.method == "(?:OPTIONS|HEAD)"/u.test(staticPolicy), false);
  assert.equal(staticRendered.workload.environment.STRIPE_API_KEY, undefined);
  assert.equal(
    staticRendered.pod.volumes!.some((v) => v.name === "stock-refresh"),
    false,
  );
  assert.deepEqual(staticRendered.workload.stockStaged, {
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
        sourceId: staticDirectId,
        bindingRef: staticDirectBinding.bindingRef,
        environment: "STRIPE_API_KEY",
        presentation: "bearer",
        rotating: false,
        credsd: ["api_0"],
      },
    ],
  });

  // Combined static + rotating OAuth direct Sources: api_0 uses credsd://api_0 (fixed, rotating: false),
  // api_1 uses credsd://api_1 (rotating: true) with stock-refresh Secret mounted RO only on box-workload.
  const combinedDeployment = {
    ...staticOnlyDeployment,
    bindings: [...staticOnlyDeployment.bindings, oauthDirectBinding],
    injectionPolicies: [
      ...staticOnlyDeployment.injectionPolicies,
      {
        bindingRef: oauthDirectBinding.bindingRef,
        allowedRequests: [{ ...linearPost, presentation: authorization }],
      },
    ],
    networkAccessPolicy: {
      allowed: [...staticOnlyDeployment.networkAccessPolicy.allowed, linearPost],
    },
  };
  const combinedContext: Context = {
    ...staticOnlyContext,
    revision: {
      ...staticOnlyContext.revision,
      credentialDeployment: combinedDeployment,
      credentialSources: [
        ...staticOnlyContext.revision.credentialSources!,
        {
          sourceId: oauthDirectId,
          sourceType: "oauth2-refresh-token",
          tokenServiceInstanceId,
          connectionTemplate: { id: "tpl_linear", version: 2 },
        },
      ],
    },
  };
  const combinedRendered = render(combinedContext, apiOptions);
  const combinedToml = combinedRendered.data["box.toml"]!;
  assert.ok(combinedToml.includes("[experimental-features]\nsecret-sources = true\n"));
  assert.ok(combinedToml.includes("[egress.api_0]"));
  assert.ok(combinedToml.includes('secret.ref = "credsd://api_0"'));
  assert.ok(combinedToml.includes('secret.env = "STRIPE_API_KEY"'));
  assert.ok(combinedToml.includes("[egress.api_1]"));
  assert.ok(combinedToml.includes('secret.ref = "credsd://api_1"'));
  assert.ok(combinedToml.includes('secret.type = "token"'));
  assert.ok(combinedToml.includes('secret.env = "LINEAR_TOKEN"'));
  assert.equal(
    combinedRendered.pod.volumes!.some((v) => v.name === "stock-refresh"),
    true,
  );
  assert.deepEqual(combinedRendered.workload.stockStaged.sources[2], {
    sourceId: oauthDirectId,
    bindingRef: oauthDirectBinding.bindingRef,
    environment: "LINEAR_TOKEN",
    presentation: "bearer",
    rotating: true,
    credsd: ["api_1"],
  });

  // Policy admission: works without any extra opt-in boolean when every destination host is listed,
  // and refuses unlisted hosts and cross-binding prefix overlaps.
  assert.equal(
    supportsStockPolicy(combinedDeployment, {
      endpoints: apiOptions.policy.network.endpoints,
    }),
    true,
  );
  const reasons: string[] = [];
  const explain = (reason: string) => reasons.push(reason);
  assert.equal(
    supportsStockPolicy(combinedDeployment, {
      endpoints: [
        { host: "api.openai.com", ports: [443] },
        { host: "api.stripe.com", ports: [443] },
      ],
      explain,
    }),
    false,
  );
  assert.deepEqual(reasons.splice(0), [
    "Strands Box does not list api.linear.app:443 in policy.network.endpoints. An Installation administrator must add it to the Strands Box Driver configuration.",
  ]);
  // A saved policy is checked by name shape only: a name the reserved-name rule now blocks still
  // passes (admission refuses it first), while a malformed name is refused.
  assert.equal(isAllowedDirectCredentialEnvironment("OCE_RESERVED"), false);
  for (const [environment, expected] of [
    ["OCE_RESERVED", true],
    ["lower", false],
    [`A${"B".repeat(128)}`, false],
  ] as const) {
    assert.equal(
      supportsStockPolicy(
        {
          ...staticOnlyDeployment,
          bindings: [
            staticOnlyDeployment.bindings[0]!,
            { ...staticDirectBinding, projection: { environment } },
          ],
        },
        { endpoints: apiOptions.policy.network.endpoints },
      ),
      expected,
      environment,
    );
  }
  // Same path / different HTTP methods across two direct bindings must be refused (Box egress cannot split by method).
  const conflictingMethodBinding = {
    bindingRef: "credential_source:cs_conflict",
    sourceRef: { kind: "credential_source" as const, namespaceId, id: "cs_conflict" },
    consumer: { kind: "credential_source" as const, sourceId: "cs_conflict" },
    projection: { environment: "STRIPE_CONFLICT_KEY" },
  };
  const stripeDelete = {
    subject: "agent" as const,
    host: "api.stripe.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "DELETE" as const, path: "/v1/charges/ch_1" },
  };
  assert.equal(
    supportsStockPolicy(
      {
        ...staticOnlyDeployment,
        bindings: [...staticOnlyDeployment.bindings, conflictingMethodBinding],
        injectionPolicies: [
          ...staticOnlyDeployment.injectionPolicies,
          {
            bindingRef: conflictingMethodBinding.bindingRef,
            allowedRequests: [{ ...stripeDelete, presentation: authorization }],
          },
        ],
        networkAccessPolicy: {
          allowed: [...staticOnlyDeployment.networkAccessPolicy.allowed, stripeDelete],
        },
      },
      { endpoints: apiOptions.policy.network.endpoints },
    ),
    false,
  );
  // Box matches a destination path on a segment boundary, so sibling paths on one host deploy
  // under two Sources; a path that covers another binding's path is refused.
  const reports = {
    ...stripeDelete,
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/reports/**" },
  };
  for (const [path, expected] of [
    ["/v1/reports-archive/**", true],
    ["/v1/reports/2026/**", false],
  ] as const) {
    const other = { ...reports, requestPolicy: { ...reports.requestPolicy, path } };
    assert.equal(
      supportsStockPolicy(
        {
          ...deployment,
          bindings: [deployment.bindings[0]!, staticDirectBinding, conflictingMethodBinding],
          injectionPolicies: [
            deployment.injectionPolicies[0]!,
            {
              bindingRef: staticDirectBinding.bindingRef,
              allowedRequests: [{ ...reports, presentation: authorization }],
            },
            {
              bindingRef: conflictingMethodBinding.bindingRef,
              allowedRequests: [{ ...other, presentation: authorization }],
            },
          ],
          networkAccessPolicy: {
            allowed: [{ ...route, subject: "agent" as const }, reports, other],
          },
        },
        { endpoints: apiOptions.policy.network.endpoints, explain },
      ),
      expected,
      path,
    );
    assert.deepEqual(
      reasons.splice(0),
      expected
        ? []
        : [
            "On Strands Box, a credential path on api.stripe.com overlaps the model route, a repository route or another binding at /v1/reports. Remove one of the overlapping bindings or narrow its path.",
          ],
    );
  }
  // Direct binding overlapping model prefix on api.openai.com is refused.
  const openaiOverlap = {
    subject: "agent" as const,
    host: "api.openai.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/**" },
  };
  assert.equal(
    supportsStockPolicy(
      {
        ...deployment,
        bindings: [deployment.bindings[0]!, staticDirectBinding],
        injectionPolicies: [
          deployment.injectionPolicies[0]!,
          {
            bindingRef: staticDirectBinding.bindingRef,
            allowedRequests: [{ ...openaiOverlap, presentation: authorization }],
          },
        ],
        networkAccessPolicy: {
          allowed: [{ ...route, subject: "agent" as const }, openaiOverlap],
        },
      },
      { endpoints: apiOptions.policy.network.endpoints },
    ),
    false,
  );
  const ghEndpoints = [
    { host: "api.openai.com", ports: [443] },
    { host: "github.com", ports: [443] },
    { host: "api.github.com", ports: [443] },
  ];
  const repository = "acme/app";
  const ghMeta = githubRepositoryMetadataRequest(repository, { subject: "agent" });
  const repoBinding = {
    bindingRef: "repository",
    sourceRef: { kind: "credential_source" as const, namespaceId, id: "cs_repo_1" },
    consumer: { kind: "repository" as const },
    projection: { environment: "GITHUB_TOKEN" },
  };
  for (const { access, publish } of [
    { access: "read", publish: false },
    { access: "write", publish: false },
    { access: "write", publish: true },
  ] as const) {
    const repoRequests = [
      ...githubRepositoryGitRequests([{ repository, access }], { subject: "agent" }),
      ...(publish ? [githubPullRequestCreationRequest(repository, { subject: "agent" })] : []),
    ];
    for (const [path, expected] of [
      ["/user", true],
      ["/repos/acme/app-tools", true],
      ["/repos/acme/**", false],
      // Admission refuses a direct GET identical to the public metadata request.
      ["/repos/acme/app", !publish],
      ["/repos/acme/app/pulls/1", !publish],
    ] as const) {
      const direct = {
        ...ghMeta,
        requestPolicy: { type: "http" as const, method: "GET" as const, path },
      };
      // The saved network union has only one copy of an identical public and injected GET.
      assert.equal(
        supportsStockPolicy(
          {
            ...deployment,
            bindings: [deployment.bindings[0]!, repoBinding, staticDirectBinding],
            injectionPolicies: [
              deployment.injectionPolicies[0]!,
              {
                bindingRef: "repository",
                allowedRequests: repoRequests.map((item) => ({
                  ...item,
                  presentation: authorization,
                })),
              },
              {
                bindingRef: staticDirectBinding.bindingRef,
                allowedRequests: [{ ...direct, presentation: authorization }],
              },
            ],
            networkAccessPolicy: {
              allowed: [
                { ...route, subject: "agent" as const },
                ...repoRequests,
                ghMeta,
                ...(path === "/repos/acme/app" ? [] : [direct]),
              ],
            },
          },
          { endpoints: ghEndpoints },
        ),
        expected,
        `${access} publish=${publish} direct=${path}`,
      );
    }
  }
});

test("strands-box-model rejects duplicate sourceId entries in revision.credentialSources", async () => {
  const { staged, stagedOptions } = await stagedStockFixture();
  const baseDeployment = staged.revision.credentialDeployment!;
  const modelSourceId = baseDeployment.bindings[0]!.sourceRef.id;
  const directSourceId = "cs_dup_direct";
  const directBinding = {
    bindingRef: `credential_source:${directSourceId}`,
    sourceRef: {
      kind: "credential_source" as const,
      namespaceId: staged.namespace.id,
      id: directSourceId,
    },
    consumer: { kind: "credential_source" as const, sourceId: directSourceId },
    projection: { environment: "STRIPE_API_KEY" },
  };
  const directRequest = {
    subject: "agent" as const,
    host: "api.stripe.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/charges" },
  };
  const apiDriver = new StrandsBoxSandboxDriver(
    {
      ...stagedOptions,
      policy: {
        network: {
          endpoints: [
            ...stagedOptions.policy.network.endpoints,
            { host: "api.stripe.com", ports: [443] },
          ],
        },
      },
    },
    {
      managed: true,
      id: staged.revision.sandboxDriverId!,
      authentication: { mode: "inCluster" },
      dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
      routing: gatewayRouting,
    },
  );
  const tokenServiceInstanceId =
    staged.revision.harnessAuth.method === "credential_source"
      ? staged.revision.harnessAuth.tokenServiceInstanceId!
      : "ts";
  const dupRevision = {
    ...staged.revision,
    credentialDeployment: {
      ...baseDeployment,
      bindings: [baseDeployment.bindings[0]!, directBinding],
      injectionPolicies: [
        baseDeployment.injectionPolicies[0]!,
        {
          bindingRef: directBinding.bindingRef,
          allowedRequests: [
            { ...directRequest, presentation: { header: "authorization" as const } },
          ],
        },
      ],
      networkAccessPolicy: {
        allowed: [...baseDeployment.networkAccessPolicy.allowed, directRequest],
      },
    },
    credentialSources: [
      {
        sourceId: modelSourceId,
        sourceType: "static" as const,
        tokenServiceInstanceId,
      },
      {
        sourceId: modelSourceId,
        sourceType: "static" as const,
        tokenServiceInstanceId,
      },
    ],
  };
  await assert.rejects(apiDriver.prepareStagedHarness({ ...staged, revision: dupRevision }, []), {
    code: "SANDBOX_HARNESS_UNSUPPORTED",
  });
});

test("stock-credsd uses Object.hasOwn when looking up refresh tokens and ignores prototype properties", async (t) => {
  const dir = await temporaryDirectory(t, "strands-credsd-proto-");
  const socketPath = await credsdSocketPath(t);
  const refreshPath = join(dir, "tokens.json");
  await writeFile(refreshPath, JSON.stringify({ tokens: {} }));
  const nowMs = Date.parse("2026-12-01T00:00:00.000Z");
  const server = await startStockCredsd({
    socketPath,
    refreshPath,
    now: () => nowMs,
    credentials: [
      {
        credential: "api_proto",
        sourceId: "constructor",
        format: "bearer",
        initial: {
          version: "v1",
          value: "initial_valid_token_value_12345",
          expiresAt: "2026-12-01T01:00:00.000Z",
        },
      },
    ],
  });
  t.after(() => server.close());
  const rpc = credsdClient(socketPath);
  const res = await rpc({ method: "credential/get", params: { credential: "api_proto" } });
  assert.deepEqual(res.result, {
    material: {
      type: "access_token",
      token: "initial_valid_token_value_12345",
      token_type: "Bearer",
    },
    expires_at: "2026-12-01T00:00:30.000Z",
  });
});

test("the Box credential deployment hook returns false for a refusal it names", async () => {
  const { sandbox, deployment } = await stagedStockFixture();
  const proxy = new StrandsBoxCredentialProxyDriver(sandbox);
  assert.equal(
    supportsStrandsBoxCredentialDeployment({ sandbox, proxy, policy: deployment }),
    true,
  );
  const id = "cs_unlisted";
  const request = {
    subject: "agent" as const,
    host: "api.unlisted.example",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/**" },
  };
  const bindingRef = `credential_source:${id}`;
  const policy = {
    ...deployment,
    bindings: [
      ...deployment.bindings,
      {
        bindingRef,
        sourceRef: { ...deployment.bindings[0]!.sourceRef, id },
        consumer: { kind: "credential_source" as const, sourceId: id },
        projection: { environment: "UNLISTED_TOKEN" },
      },
    ],
    injectionPolicies: [
      ...deployment.injectionPolicies,
      { bindingRef, allowedRequests: [{ ...request, presentation: { header: "authorization" } }] },
    ],
    networkAccessPolicy: { allowed: [...deployment.networkAccessPolicy.allowed, request] },
  };
  // The Worker rechecks a staged revision with this hook and refuses unless it returns true.
  assert.equal(supportsStrandsBoxCredentialDeployment({ sandbox, proxy, policy }), false);
  const reasons: string[] = [];
  assert.equal(
    supportsStrandsBoxCredentialDeployment({
      sandbox,
      proxy,
      policy,
      explain: (reason) => reasons.push(reason),
    }),
    false,
  );
  assert.deepEqual(reasons, [
    "Strands Box does not list api.unlisted.example:443 in policy.network.endpoints. An Installation administrator must add it to the Strands Box Driver configuration.",
  ]);
});

test("Strands Box public-https-443 mode validates excludedCidrs, renders CIDR-except egress, and compiles grouped GET-only Actions downloads without egress credential blocks", async () => {
  const base = selection("oce-tenant");
  const stockWithRepo = {
    ...base,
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
  // enabling Actions downloads by default for eligible repositories.
  const defaultStockWithRepo = {
    ...stockWithRepo,
    policy: {
      network: {
        endpoints: stockWithRepo.policy.network.endpoints,
      },
    },
  };
  assert.deepEqual(validateConfiguration(defaultStockWithRepo), []);
  const defaultStockDriver = new StrandsBoxSandboxDriver(defaultStockWithRepo, {
    ...driverSelection,
    managed: true,
  });
  assert.equal(defaultStockDriver.networkEgressMode, "public-https-443");
  assert.equal(defaultStockDriver.deploymentNetworkGrantsEnabled, true);
  const genericGrant = {
    ...githubActionsDownloadGrants("agent")[0]!,
    host: "assets-*.downloads.example.test",
  };
  assert.equal(
    defaultStockDriver.admitNetworkPolicy!([], 1, undefined, { deploymentGrants: [genericGrant] })
      .deploymentGrants?.[0]?.host,
    genericGrant.host,
  );
  assert.throws(
    () =>
      defaultStockDriver.admitNetworkPolicy!([], 1, undefined, {
        deploymentGrants: [{ ...genericGrant, host: "assets-**.example.test" }],
      }),
    { name: "Error", message: /whole-Agent HTTPS access/ },
  );
  assert.throws(
    () =>
      defaultStockDriver.admitNetworkPolicy!(
        [
          {
            id: "ordinary",
            binary: "/usr/bin/curl",
            host: "assets-*.example.test",
            ports: [{ from: 443, to: 443 }],
          },
        ],
        1,
      ),
    { name: "Error", message: "Staged Box admits only its configured whole-Agent profile." },
  );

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
    new StrandsBoxSandboxDriver(explicitPublicNoCidrs, { ...driverSelection, managed: true })
      .networkEgressMode,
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
  const pinnedOptOutDriver = new StrandsBoxSandboxDriver(pinnedOptOut, {
    ...driverSelection,
    managed: true,
  });
  assert.equal(pinnedOptOutDriver.networkEgressMode, "pinned-endpoints");
  assert.equal(pinnedOptOutDriver.deploymentNetworkGrantsEnabled, false);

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

  // Built-in IPv4/IPv6 exclusions must each be a canonical strict subset under Kubernetes CIDR rules
  // (no IPv4-mapped IPv6 CIDRs like ::ffff:0:0/96, which Kubernetes parses as IPv4 and rejects under ::/0).
  assert.ok(!STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT.some((cidr) => /ffff/iu.test(cidr)));
  for (const cidr of STRANDS_BOX_PUBLIC_HTTPS_443_IPV4_EXCEPT) {
    assert.deepEqual(parseStrandsBoxExcludedCidr(cidr), { family: 4, canonical: cidr });
  }
  for (const cidr of STRANDS_BOX_PUBLIC_HTTPS_443_IPV6_EXCEPT) {
    assert.deepEqual(parseStrandsBoxExcludedCidr(cidr), { family: 6, canonical: cidr });
  }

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

  // Invalid excludedCidrs and non-443 ports are rejected.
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
    "::ffff:0:0/96",
    "::ffff:0.0.0.0/96",
    "::ffff:10.0.0.0/104",
    "::FFFF:192.0.2.0/120",
    "0:0:0:0:0:ffff:a00:0/104",
    "::ffff:192.0.2.1/128",
    "::ffff:0:0/32",
  ]) {
    assert.equal(parseStrandsBoxExcludedCidr(badCidr), undefined, `expected ${badCidr} rejected`);
    assert.throws(
      () => strandsBoxPublicHttps443Egress([badCidr]),
      /Invalid Strands Box excluded/u,
      `expected ${badCidr} to throw in strandsBoxPublicHttps443Egress`,
    );
    assert.ok(
      validateConfiguration({
        ...stockWithRepo,
        policy: { network: { ...stockWithRepo.policy.network, excludedCidrs: [badCidr] } },
      }).length > 0,
      `expected ${badCidr} to fail validation`,
    );
  }
  // Non-IPv4-mapped IPv6 CIDRs adjacent to ::ffff:0:0/96 remain valid strict subsets of ::/0.
  assert.deepEqual(parseStrandsBoxExcludedCidr("0:0:0:0:1:ffff:0:0/96"), {
    family: 6,
    canonical: "::1:ffff:0:0/96",
  });
  assert.deepEqual(parseStrandsBoxExcludedCidr("::fffe:0:0/96"), {
    family: 6,
    canonical: "::fffe:0:0/96",
  });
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

  const actionsMatches = sandboxDeploymentNetworkRequests(githubActionsDownloadGrants("agent"));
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
        projection: { environment: "OPENAI_API_KEY" },
      },
      {
        bindingRef: "repository",
        sourceRef: { kind: "credential_source" as const, namespaceId: "ns-1", id: "repo-1" },
        consumer: { kind: "repository" as const },
        projection: { environment: "GITHUB_TOKEN" },
      },
    ],
    injectionPolicies: [
      {
        bindingRef: "model",
        allowedRequests: [
          { ...STOCK_RESPONSES_MATCH, presentation: { header: "authorization" as const } },
        ],
      },
      {
        bindingRef: "repository",
        allowedRequests: [{ ...gitReadMatch, presentation: { header: "authorization" as const } }],
      },
    ],
  };

  // Admitted by default (egressMode omitted or public-https-443), refused under pinned-endpoints or explicit opt-out.
  assert.equal(
    supportsStockPolicy(policy, {
      deploymentGrants: githubActionsDownloadGrants("agent"),
      endpoints: stockWithRepo.policy.network.endpoints,
    }),
    true,
  );
  assert.equal(
    supportsStockPolicy(policy, {
      deploymentGrants: githubActionsDownloadGrants("agent"),
      endpoints: stockWithRepo.policy.network.endpoints,
      egressMode: "public-https-443",
    }),
    true,
  );
  assert.equal(
    supportsStockPolicy(policy, {
      deploymentGrants: githubActionsDownloadGrants("agent"),
      endpoints: stockWithRepo.policy.network.endpoints,
      egressMode: "pinned-endpoints",
    }),
    false,
  );
  assert.equal(
    supportsStockPolicy(policy, {
      deploymentGrants: githubActionsDownloadGrants("agent"),
      endpoints: stockWithRepo.policy.network.endpoints,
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
        deploymentGrants: githubActionsDownloadGrants("agent"),
        endpoints: stockWithRepo.policy.network.endpoints,
        egressMode: "public-https-443",
      },
    ),
    false,
  );

  // The exact and wildcard storage routes share GET-only Cedar permits without credential blocks.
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
  assert.ok(cedar.includes('context.input.host like "productionresultssa*.blob.core.windows.net"'));
  assert.ok(cedar.includes('!(context.input.host like "*.*.*.*.*.*")'));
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

  // Saved-revision recovery preserves frozen Actions downloads when deploymentNetworkGrants is turned off.
  const {
    staged,
    deployment: stagedDeployment,
    stagedOptions,
    route,
    sourceId,
  } = await stagedStockFixture();
  const optedOutOptions = {
    ...stagedOptions,
    policy: {
      ...stagedOptions.policy,
      deploymentNetworkGrants: false,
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
        },
      },
    ],
    injectionPolicies: [
      stagedDeployment.injectionPolicies[0]!,
      {
        bindingRef: "repository",
        allowedRequests: [{ ...gitReadMatch, presentation: { header: "authorization" as const } }],
      },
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
        deploymentGrants: githubActionsDownloadGrants("agent"),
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
      'context.input.host like "productionresultssa*.blob.core.windows.net"',
    ),
  );
  assert.doesNotMatch(
    renderedRecovered.data["box.toml"]!,
    /results-receiver|blob\.core\.windows\.net/u,
  );

  // Fresh admission honors deploymentNetworkGrants: false; Worker recovery preserves the saved revision.
  const optedOutDriver = new StrandsBoxSandboxDriver(optedOutOptions, {
    ...driverSelection,
    managed: true,
    id: staged.revision.sandboxDriverId!,
  });
  const optedOutProxy = new StrandsBoxCredentialProxyDriver(optedOutDriver);
  assert.equal(
    supportsStrandsBoxCredentialDeployment({
      sandbox: optedOutDriver,
      proxy: optedOutProxy,
      policy: savedPolicy,
      deploymentGrants: githubActionsDownloadGrants("agent"),
    }),
    false,
  );
  assert.equal(
    supportsStrandsBoxCredentialDeployment({
      sandbox: optedOutDriver,
      proxy: optedOutProxy,
      policy: savedPolicy,
      deploymentGrants: githubActionsDownloadGrants("agent"),
      enforceAdmissionOptOut: false,
    }),
    true,
  );
});

test("Strands Box compiles GitHub commit checks and statuses reads with guardRepositoryFamily and rejects writes", () => {
  const sourceId = "src-model-checks";
  const repoSourceId = "src-repo-checks";
  const checksMatches = [
    {
      subject: "agent" as const,
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: {
        type: "http" as const,
        method: "GET" as const,
        path: "/repos/acme/app/commits/**",
      },
      presentation: { header: "authorization" as const },
    },
    {
      subject: "agent" as const,
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: {
        type: "http" as const,
        method: "GET" as const,
        path: "/repos/acme/app/check-runs/**",
      },
      presentation: { header: "authorization" as const },
    },
    {
      subject: "agent" as const,
      host: "api.github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: {
        type: "http" as const,
        method: "GET" as const,
        path: "/repos/acme/app/check-suites/**",
      },
      presentation: { header: "authorization" as const },
    },
  ];
  const gitMatches = [
    {
      subject: "agent" as const,
      host: "github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: {
        type: "http" as const,
        method: "GET" as const,
        path: "/acme/app.git/info/refs",
      },
      presentation: { header: "authorization" as const },
    },
    {
      subject: "agent" as const,
      host: "github.com",
      ports: [{ from: 443, to: 443 }],
      requestPolicy: {
        type: "http" as const,
        method: "POST" as const,
        path: "/acme/app.git/git-upload-pack",
      },
      presentation: { header: "authorization" as const },
    },
  ];
  const makePolicy = (repoRequests: readonly CredentialInjectionRule[]): DeploymentPolicy => ({
    networkAccessPolicy: {
      allowed: [
        STOCK_RESPONSES_MATCH,
        ...gitMatches.map(injectionRequestMatch),
        ...repoRequests.map(injectionRequestMatch),
      ],
    },
    bindings: [
      {
        bindingRef: "model",
        sourceRef: { kind: "credential_source", namespaceId: "ns-checks", id: sourceId },
        consumer: { kind: "model", providerId: "openai" },
        projection: { environment: "OPENAI_API_KEY" },
      },
      {
        bindingRef: "repository",
        sourceRef: { kind: "credential_source", namespaceId: "ns-checks", id: repoSourceId },
        consumer: { kind: "repository" },
        projection: { environment: "GITHUB_TOKEN" },
      },
    ],
    injectionPolicies: [
      {
        bindingRef: "model",
        allowedRequests: [{ ...STOCK_RESPONSES_MATCH, presentation: { header: "authorization" } }],
      },
      {
        bindingRef: "repository",
        allowedRequests: [...gitMatches, ...repoRequests],
      },
    ],
  });
  const endpoints = [
    { host: "api.openai.com", ports: [443] },
    { host: "github.com", ports: [443] },
    { host: "api.github.com", ports: [443] },
  ];

  // Both checks+statuses (3 routes) and statuses-only (commits only) are supported in pinned-endpoints mode.
  for (const subset of [checksMatches, [checksMatches[0]!]]) {
    const policy = makePolicy(subset);
    assert.equal(supportsStockPolicy(policy, { egressMode: "pinned-endpoints", endpoints }), true);
    const compiled = compileStockRoutes(policy);
    assert.ok(compiled.expectedPhantomEnvs.includes("GITHUB_TOKEN"));
    const cedar = compileStockPolicy(policy);
    for (const req of subset) {
      const base = req.requestPolicy.path.slice(0, -3);
      assert.ok(cedar.includes(`context.input.path == ${JSON.stringify(base)}`), base);
      assert.ok(cedar.includes(`context.input.path like ${JSON.stringify(`${base}/*`)}`), base);
      assert.ok(
        cedar.includes(`!(context.input.path like ${JSON.stringify(`${base}/*..*`)})`),
        `guardRepositoryFamily must protect ${base}`,
      );
      assert.ok(
        cedar.includes(`!(context.input.path like ${JSON.stringify(`${base}/*.+*.*`)})`),
        `guardRepositoryFamily must block dot-plus segments on ${base}`,
      );
    }
    assert.ok(cedar.includes('!(context.input.path like "*%*")'));
    assert.ok(cedar.includes('!(context.input.path like "*;*")'));
    assert.ok(cedar.includes('!(context.input.path like "*//*")'));
    const toml = compiled.routes[0]!.egress;
    for (const req of subset) {
      const base = req.requestPolicy.path.slice(0, -3);
      assert.ok(toml.includes(`"api.github.com:443${base}"`), base);
    }
  }

  // Reject POST/PATCH/DELETE on /commits/**, /check-runs/**, /check-suites/**.
  for (const method of ["POST", "PATCH", "DELETE"] as const) {
    for (const resource of ["commits", "check-runs", "check-suites"] as const) {
      const badPolicy = makePolicy([
        {
          subject: "agent",
          host: "api.github.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method, path: `/repos/acme/app/${resource}/**` },
          presentation: { header: "authorization" },
        },
      ]);
      assert.equal(
        supportsStockPolicy(badPolicy, { egressMode: "public-https-443", endpoints }),
        false,
        `must reject ${method} /repos/acme/app/${resource}/**`,
      );
    }
  }
});

test("Strands Box renders Write as guarded issue and pull request write subtrees", () => {
  const agent = { subject: "agent" } as const;
  const rule = (match: DeploymentRequestMatch): CredentialInjectionRule => ({
    ...match,
    presentation: { header: "authorization" },
  });
  const reads = (repository: string, id: string) =>
    [
      ...githubRepositoryReadRequests("repos", repository),
      ...githubRepositoryReadRequests("repositories", id),
    ].map(githubRepositoryReadForAgent);
  const makePolicy = (
    grants: readonly RepositoryNetworkGrant[],
    api: readonly DeploymentRequestMatch[],
  ): DeploymentPolicy => {
    const repository = [...githubRepositoryGitRequests(grants, agent), ...api].map(rule);
    return {
      networkAccessPolicy: {
        allowed: [STOCK_RESPONSES_MATCH, ...repository.map(injectionRequestMatch)],
      },
      bindings: [
        {
          bindingRef: "model",
          sourceRef: { kind: "credential_source", namespaceId: "ns-writes", id: "src-model" },
          consumer: { kind: "model", providerId: "openai" },
          projection: { environment: "OPENAI_API_KEY" },
        },
        {
          bindingRef: "repository",
          sourceRef: { kind: "credential_source", namespaceId: "ns-writes", id: "src-repository" },
          consumer: { kind: "repository" },
          projection: { environment: "GITHUB_TOKEN" },
        },
      ],
      injectionPolicies: [
        {
          bindingRef: "model",
          allowedRequests: [
            { ...STOCK_RESPONSES_MATCH, presentation: { header: "authorization" } },
          ],
        },
        { bindingRef: "repository", allowedRequests: repository },
      ],
    };
  };
  // What admission emits for a uniform Write Agent and for a mixed one (Write on app, Read on docs).
  const uniform = makePolicy(
    [{ repository: "acme/app", access: "write" }],
    [
      githubPullRequestCreationRequest("acme/app", agent),
      ...githubRepositoryWriteRequests("acme/app", "pulls", agent),
      githubIssueCreationRequest("acme/app", agent),
      ...githubRepositoryWriteRequests("acme/app", "issues", agent),
      ...reads("acme/app", "1001"),
    ],
  );
  const mixed = makePolicy(
    [
      { repository: "acme/app", access: "write" },
      { repository: "acme/docs", access: "read" },
    ],
    [
      githubPullRequestCreationRequest("acme/app", agent),
      ...reads("acme/app", "1001"),
      ...reads("acme/docs", "1002"),
    ],
  );
  const endpoints = [
    { host: "api.openai.com", ports: [443] },
    { host: "github.com", ports: [443] },
    { host: "api.github.com", ports: [443] },
  ];
  const cedarLike = (value: string, pattern: string) =>
    new RegExp(
      `^${pattern.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*")}$`,
      "su",
    ).test(value);
  // Evaluate the rendered api.github.com request clause with Cedar `==`, `like`, `&&`, `||` and `!`.
  const admits = (policy: DeploymentPolicy) => {
    const permit = compileStockPolicy(policy)
      .split("@id")
      .find((block) => block.includes("http:request") && block.includes('"api.github.com"'));
    const when = /when \{([\s\S]*?)\};/u.exec(permit ?? "")?.[1]?.trim();
    assert.ok(when);
    return (method: string, path: string) => {
      const js = when
        .replace(/context\.input\.host == "([^"]+)"/gu, (_, host) =>
          String(host === "api.github.com"),
        )
        .replace(/context\.input\.port == (\d+)/gu, (_, port) => String(Number(port) === 443))
        .replace(/context\.input\.intercepted/gu, "true")
        .replace(/context\.input\.method == "([^"]+)"/gu, (_, m) => String(m === method))
        .replace(/context\.input\.path == "([^"]+)"/gu, (_, p) => String(p === path))
        .replace(/context\.input\.path like "([^"]+)"/gu, (_, p) => String(cedarLike(path, p)));
      assert.match(js, /^[truefals&|!() ]+$/u, js);
      return Boolean(new Function(`return (${js});`)());
    };
  };
  const expectCases = (
    policy: DeploymentPolicy,
    admitted: readonly GitHubWriteCase[],
    refused: readonly GitHubWriteCase[],
  ) => {
    assert.equal(supportsStockPolicy(policy, { egressMode: "public-https-443", endpoints }), true);
    const evaluate = admits(policy);
    for (const [method, path] of admitted) {
      assert.equal(evaluate(method, path), true, `admit ${method} ${path}`);
    }
    for (const [method, path] of refused) {
      assert.equal(evaluate(method, path), false, `refuse ${method} ${path}`);
    }
  };
  // The escape guard keeps plain and encoded traversal inside each write family.
  expectCases(uniform, UNIFORM_WRITE_ADMITTED, [
    ...UNIFORM_WRITE_REFUSED,
    ...WRITE_TRAVERSAL_REFUSED,
  ]);
  expectCases(mixed, MIXED_WRITE_ADMITTED, MIXED_WRITE_REFUSED);
});

test("Strands Box public Git reads render Cedar predicates, scope managed gitconfig/destinations, and reject direct github.com conflicts", async (t) => {
  const { staged, deployment, stagedOptions, route, sourceId } = await stagedStockFixture();
  const githubOptions = {
    ...stagedOptions,
    policy: {
      ...stagedOptions.policy,
      network: {
        endpoints: [
          { host: "api.openai.com", ports: [443] },
          { host: "github.com", ports: [443] },
        ],
      },
    },
  };
  const publicDefaults = {
    [STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME]: strandsBoxPublicGitReadRule(),
  };
  const modelWithPublicGit: Context = {
    ...staged,
    revision: {
      ...staged.revision,
      sandboxPolicy: {
        ...staged.revision.sandboxPolicy!,
        defaults: publicDefaults,
      },
    },
  };

  // Accepted with github.com:443; refused without github.com:443 or with tampered defaults.
  validateStockRevision(modelWithPublicGit.revision, githubOptions);
  assert.throws(
    () => validateStockRevision(modelWithPublicGit.revision, stagedOptions),
    /cannot preserve/,
  );
  assert.throws(
    () =>
      validateStockRevision(
        {
          ...modelWithPublicGit.revision,
          sandboxPolicy: {
            ...modelWithPublicGit.revision.sandboxPolicy!,
            defaults: {
              [STRANDS_BOX_PUBLIC_GIT_READ_RULE_NAME]: {
                ...strandsBoxPublicGitReadRule(),
                extra: true,
              },
            },
          },
        },
        githubOptions,
      ),
    /cannot preserve/,
  );

  // Older revision with defaults: {} is never retrofitted with public Git reads even when github.com:443 is configured.
  const olderRendered = render(staged, githubOptions);
  assert.equal(
    olderRendered.data["policy.dw"]!.includes('context.input.host == "github.com"'),
    false,
  );
  assert.equal(olderRendered.data["policy.dw"]!.includes('@id("admitted_tools")'), false);
  assert.equal(olderRendered.data["box.toml"]!.includes('"/usr/bin/git"'), false);

  // Model-only revision with oce-public-git-reads (no GitHub App binding):
  // emits github.com:443 connect+request, admits /usr/bin/git without gh/curl/credsd/egress.github_git.
  const publicOnly = render(modelWithPublicGit, githubOptions);
  const publicPolicy = publicOnly.data["policy.dw"]!;
  const publicToml = publicOnly.data["box.toml"]!;
  assert.ok(
    publicPolicy.includes('context.input.host == "github.com" && context.input.port == 443'),
  );
  // Written out so that a widened path pattern or a dropped guard fails here.
  const guard =
    '!(context.input.path like "*%*") && !(context.input.path like "*;*") && !(context.input.path like "*//*")';
  for (const predicate of [
    `context.input.method == "GET" && context.input.path like "/*/*/info/refs" && !(context.input.path like "/*/*/*/info/refs") && ${guard}`,
    `context.input.method == "POST" && context.input.path like "/*/*/git-upload-pack" && !(context.input.path like "/*/*/*/git-upload-pack") && ${guard}`,
  ]) {
    assert.ok(publicPolicy.includes(predicate), `missing predicate: ${predicate}`);
  }
  assert.equal(publicPolicy.includes("git-receive-pack"), false);
  // Box removes dot segments before policy; the guards left are contains-patterns
  // and must not refuse a repository name with two dots.
  const publicGuards = [
    ...new Set(
      [...publicPolicy.matchAll(/!\(context\.input\.path like "\*([^"*]+)\*"\)/gu)].map(
        ([, fragment]) => fragment!,
      ),
    ),
  ];
  assert.deepEqual(publicGuards, ["%", ";", "//"]);
  for (const path of ["/acme/repo..one/info/refs", "/acme/repo..one.git/git-upload-pack"]) {
    assert.equal(
      publicGuards.some((fragment) => path.includes(fragment)),
      false,
      path,
    );
  }
  assert.ok(publicPolicy.includes('@id("admitted_tools")'));
  assert.ok(publicPolicy.includes('context.input.program_path == "/usr/bin/git"'));
  assert.equal(publicPolicy.includes('"/usr/local/bin/gh"'), false);
  assert.equal(publicPolicy.includes('"/usr/bin/curl"'), false);
  assert.equal(publicPolicy.includes('@id("oce_skills")'), false);
  assert.equal(publicToml.includes("[egress.github_git]"), false);
  assert.equal(publicToml.includes("OCE_GITHUB_GIT_AUTH"), false);
  assert.equal(publicToml.includes("secret-sources = true"), false);
  assert.ok(publicToml.includes('"/usr/bin/git"'));
  assert.ok(publicToml.includes('"/usr/lib/git-core"'));
  assert.ok(publicToml.includes('"/usr/share/git-core"'));
  assert.ok(publicToml.includes('GIT_CONFIG_GLOBAL = "/home/node/tmp/gitconfig"'));
  assert.ok(publicToml.includes('GIT_TERMINAL_PROMPT = "0"'));
  assert.equal(publicOnly.workload.environment.GIT_CONFIG_GLOBAL, "/home/node/tmp/gitconfig");
  assert.equal(publicOnly.workload.environment.GIT_TERMINAL_PROMPT, "0");
  assert.equal(publicOnly.workload.managedGitRepositories, undefined);

  // Managed repository (Write on acme/app) + oce-public-git-reads:
  // keeps ONE connect + ONE request permit for github.com:443, keeps [egress.github_git]
  // strictly scoped to acme/app.git, and scopes inner.mjs gitconfig to acme/app.git only.
  const namespaceId = staged.revision.namespaceId;
  const repoSourceId = "src-github-public-coexist";
  const gitRequests = githubRepositoryGitRequests([{ repository: "acme/app", access: "write" }], {
    subject: "agent",
  });
  const repoDeployment = {
    ...deployment,
    bindings: [
      deployment.bindings[0]!,
      {
        bindingRef: "repository",
        sourceRef: { kind: "credential_source" as const, namespaceId, id: repoSourceId },
        consumer: { kind: "repository" as const },
        projection: { environment: "GITHUB_TOKEN" },
      },
    ],
    injectionPolicies: [
      deployment.injectionPolicies[0]!,
      {
        bindingRef: "repository",
        allowedRequests: gitRequests.map((req) => ({
          ...req,
          presentation: { header: "authorization" as const },
        })),
      },
    ],
    networkAccessPolicy: {
      allowed: [{ ...route, subject: "agent" as const }, ...gitRequests],
    },
  };
  assert.equal(staged.revision.harnessAuth?.method, "credential_source");
  const tokenServiceInstanceId = staged.revision.harnessAuth.tokenServiceInstanceId!;
  const mixedContext: Context = {
    ...modelWithPublicGit,
    revision: {
      ...modelWithPublicGit.revision,
      sandboxPolicy: {
        ...modelWithPublicGit.revision.sandboxPolicy!,
        repositoryNetworkPolicy: admitRepositoryNetworkPolicy(
          [{ repository: "acme/app", access: "write" }],
          [{ repository: "acme/app", access: "write" }],
        )!,
      },
      credentialDeployment: repoDeployment,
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
  validateStockRevision(mixedContext.revision, githubOptions);
  const mixed = render(mixedContext, githubOptions);
  const mixedPolicy = mixed.data["policy.dw"]!;
  const mixedToml = mixed.data["box.toml"]!;
  assert.equal(
    [...mixedPolicy.matchAll(/context\.input\.host == "github\.com"/gu)].length,
    2,
    "expected exactly 1 net:connect and 1 http:request permit for github.com:443",
  );
  assert.ok(
    mixedPolicy.includes(
      'context.input.method == "POST" && context.input.path == "/acme/app.git/git-receive-pack"',
    ),
  );
  for (const predicate of PUBLIC_GIT_READ_CEDAR_PREDICATES) {
    assert.ok(mixedPolicy.includes(predicate));
  }
  assert.ok(
    mixedToml.includes(
      'destinations = ["github.com:443/acme/app.git/info/refs","github.com:443/acme/app.git/git-upload-pack","github.com:443/acme/app.git/git-receive-pack"]',
    ),
  );
  assert.deepEqual(mixed.workload.managedGitRepositories, ["acme/app"]);
  // A repository revision saved without the default keeps the base workload.json.
  const savedWithoutDefault = render(
    {
      ...mixedContext,
      revision: {
        ...mixedContext.revision,
        sandboxPolicy: { ...mixedContext.revision.sandboxPolicy!, defaults: {} },
      },
    },
    githubOptions,
  );
  assert.equal(Object.hasOwn(savedWithoutDefault.workload, "managedGitRepositories"), false);

  // Feed the gitconfig inner.mjs writes to git's own URL matcher.
  const tempDir = await mkdtemp(join(tmpdir(), "box-pubgit-"));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const phantom = `strands_box_${"0".repeat(64)}`;
  const header = `Authorization: Basic ${Buffer.from(`x-access-token:${phantom}`).toString("base64")}`;
  const headerFor = async (config: string, url: string) => {
    const file = join(tempDir, "gitconfig");
    await writeFile(file, config);
    const result = spawnSync(
      "git",
      ["config", "--file", file, "--get-urlmatch", "http.extraHeader", url],
      { encoding: "utf8" },
    );
    return result.status === 0 ? result.stdout.trim() : undefined;
  };
  const scoped = stockGitConfig(phantom, mixed.workload.managedGitRepositories);
  for (const url of [
    "https://github.com/acme/app.git/info/refs",
    "https://github.com/acme/app.git/",
  ]) {
    assert.equal(await headerFor(scoped, url), header, url);
  }
  for (const url of [
    "https://github.com/octocat/Hello-World/info/refs",
    "https://github.com/octocat/Hello-World.git/info/refs",
    "https://github.com/acme/app/info/refs",
    "https://github.com/Acme/App.git/info/refs",
    "https://github.com/acme/app.git2/info/refs",
  ]) {
    assert.equal(await headerFor(scoped, url), undefined, url);
  }
  // Without the list (a revision saved without public reads), the header stays host-wide.
  const hostWide = stockGitConfig(phantom, savedWithoutDefault.workload.managedGitRepositories);
  assert.equal(
    await headerFor(hostWide, "https://github.com/octocat/Hello-World.git/info/refs"),
    header,
  );
  // Public reads alone carry no header.
  assert.equal(
    await headerFor(
      stockGitConfig(undefined, publicOnly.workload.managedGitRepositories),
      "https://github.com/octocat/Hello-World.git/info/refs",
    ),
    undefined,
  );

  // Direct API Source on github.com:443 conflicts with github-public-git default, but succeeds with [].
  const directGitHubId = "cs_direct_github_1";
  const directGitHubReq = {
    subject: "agent" as const,
    host: "github.com",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/custom/endpoint" },
  };
  const directGitHubPolicy = {
    ...deployment,
    bindings: [
      deployment.bindings[0]!,
      {
        bindingRef: `credential_source:${directGitHubId}`,
        sourceRef: { kind: "credential_source" as const, namespaceId, id: directGitHubId },
        consumer: { kind: "credential_source" as const, sourceId: directGitHubId },
        projection: { environment: "CUSTOM_GH_TOKEN" },
      },
    ],
    injectionPolicies: [
      deployment.injectionPolicies[0]!,
      {
        bindingRef: `credential_source:${directGitHubId}`,
        allowedRequests: [
          { ...directGitHubReq, presentation: { header: "authorization" as const } },
        ],
      },
    ],
    networkAccessPolicy: {
      allowed: [{ ...route, subject: "agent" as const }, directGitHubReq],
    },
  };
  const driverSelection = {
    authentication: { mode: "inCluster" as const },
    routing: gatewayRouting,
    dns: { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } },
  };
  const enabledDriver = new StrandsBoxSandboxDriver(githubOptions, {
    ...driverSelection,
    managed: true,
    id: staged.revision.sandboxDriverId!,
  });
  const enabledProxy = new StrandsBoxCredentialProxyDriver(enabledDriver);
  const reasons: string[] = [];
  assert.equal(
    supportsStrandsBoxCredentialDeployment({
      sandbox: enabledDriver,
      proxy: enabledProxy,
      policy: directGitHubPolicy,
      explain: (reason) => reasons.push(reason),
    }),
    false,
  );
  assert.equal(
    reasons[0],
    "On Strands Box, a Source Template destination on github.com:443 conflicts with public Git reads. Remove that destination, or set sandboxNetworkPolicyDefaults to [] in the Installation.",
  );
  // The API cuts error messages at 256 characters (MESSAGE_CAP in apps/controller/src/http/errors.ts).
  assert.ok(reasons[0]!.length <= 256, `${reasons[0]!.length} characters`);

  const optedOutGitDriver = new StrandsBoxSandboxDriver(githubOptions, {
    ...driverSelection,
    managed: true,
    id: staged.revision.sandboxDriverId!,
    sandboxNetworkPolicyDefaults: [],
  });
  const optedOutGitProxy = new StrandsBoxCredentialProxyDriver(optedOutGitDriver);
  assert.equal(
    supportsStrandsBoxCredentialDeployment({
      sandbox: optedOutGitDriver,
      proxy: optedOutGitProxy,
      policy: directGitHubPolicy,
    }),
    true,
  );
});
