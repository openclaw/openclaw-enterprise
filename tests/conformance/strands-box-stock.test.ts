import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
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
import { compileStockRoutes } from "../../apps/controller/src/drivers/sandbox/strands-box-config.ts";
import { validateConfiguration } from "../../apps/controller/src/drivers/sandbox/strands-box.ts";
import { startStockCredsd } from "../../deploy/runtime/strands-box/stock-credsd.mjs";
import { preparedHarness, selection, stagedStockFixture } from "../fixtures/strands-box.ts";
import { gatewayRouting } from "../helpers/kubernetes-routed-scenarios.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

type Context = Parameters<typeof strandsBoxResources>[0];

const gateway = {
  host: "gateway.oce.svc",
  port: 18789,
};

function render(context: Context, options = selection(context.namespace.name)) {
  const dns = { namespace: "kube-system", podLabels: { "k8s-app": "kube-dns" } };
  const staticPolicy = strandsBoxStaticNetworkPolicy(context, options, {}, dns, gatewayRouting);
  const resources = strandsBoxResources(
    context,
    options,
    "box",
    {},
    "a".repeat(64),
    "b".repeat(64),
    { ...gateway, egress: strandsBoxGatewayEgress(gatewayRouting) },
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

test("configuration validation accepts arm64 and amd64 and rejects missing or unsupported architectures", () => {
  for (const arch of ["arm64", "amd64"]) {
    assert.deepEqual(validateConfiguration(selection(undefined, arch)), []);
    assert.deepEqual(validateConfiguration(selection("oce-tenant", arch)), []);
  }
  for (const nodeSelector of [
    { "oce-role": "agents" },
    { "kubernetes.io/arch": "" },
    { "kubernetes.io/arch": "ppc64le" },
  ] as Readonly<Record<string, string>>[]) {
    const errors = validateConfiguration({
      ...selection("oce-tenant"),
      kubernetes: { ...selection("oce-tenant").kubernetes, nodeSelector },
    });
    assert.deepEqual(errors, [
      {
        path: "/kubernetes/nodeSelector",
        code: "INVALID_VALUE",
        message: "Select explicitly qualified ARM64 or AMD64 nodes.",
      },
    ]);
  }
});

test("amd64 rendering selects x86-64 library paths while arm64 stays byte-identical", async () => {
  const context = await preparedHarness();

  const armStock = render(context, selection(context.namespace.name, "arm64"));
  const amdStock = render(context, selection(context.namespace.name, "amd64"));
  const armReceiver = render(context, selection(undefined, "arm64"));
  const amdReceiver = render(context, selection(undefined, "amd64"));

  const armExec =
    'exec = ["/usr/bin/tini", "/usr/bin/env", "/usr/local/bin/node", "/usr/lib/aarch64-linux-gnu", "/app/node_modules", "/opt/oce/runtime"]';
  const amdExec =
    'exec = ["/usr/bin/tini", "/usr/bin/env", "/usr/local/bin/node", "/usr/lib/x86_64-linux-gnu", "/app/node_modules", "/opt/oce/runtime"]';

  assert.ok(armStock.data["box.toml"]!.includes(armExec));
  assert.ok(armReceiver.data["box.toml"]!.includes(armExec));
  assert.ok(!armStock.data["box.toml"]!.includes("/usr/lib/x86_64-linux-gnu"));
  assert.ok(!armStock.data["box.toml"]!.includes("/usr/lib64"));

  assert.ok(amdStock.data["box.toml"]!.includes(amdExec));
  assert.ok(amdReceiver.data["box.toml"]!.includes(amdExec));
  assert.ok(!amdStock.data["box.toml"]!.includes("/usr/lib/aarch64-linux-gnu"));
  assert.ok(!amdStock.data["box.toml"]!.includes("/usr/lib64"));
  assert.equal(amdStock.pod.nodeSelector?.["kubernetes.io/arch"], "amd64");
  assert.ok(!amdStock.pod.initContainers!.some(({ name }) => name === "prepare-shared-runtime"));

  const armPrepare = armReceiver.pod.initContainers!.find(
    ({ name }) => name === "prepare-shared-runtime",
  )!;
  const amdPrepare = amdReceiver.pod.initContainers!.find(
    ({ name }) => name === "prepare-shared-runtime",
  )!;
  assert.ok(armPrepare.command!.includes("usr/lib/aarch64-linux-gnu"));
  assert.ok(!armPrepare.command!.includes("usr/lib/x86_64-linux-gnu"));
  assert.ok(!armPrepare.command!.includes("usr/lib64"));
  assert.ok(amdPrepare.command!.includes("usr/lib/x86_64-linux-gnu"));
  assert.ok(amdPrepare.command!.includes("usr/lib64"));
  assert.ok(!amdPrepare.command!.includes("usr/lib/aarch64-linux-gnu"));

  const sharedMounts = (pod: typeof armReceiver.pod, containerName: string) =>
    pod.containers
      .find(({ name }) => name === containerName)!
      .volumeMounts!.filter(({ name }) => name === "shared-runtime")
      .map(({ mountPath, subPath }) => ({ mountPath, subPath }));

  for (const container of ["agent", "box-workload"]) {
    const armPaths = sharedMounts(armReceiver.pod, container);
    assert.ok(
      armPaths.some(
        (m) =>
          m.mountPath === "/usr/lib/aarch64-linux-gnu" &&
          m.subPath === "image/usr/lib/aarch64-linux-gnu",
      ),
    );
    assert.ok(!armPaths.some((m) => m.mountPath === "/usr/lib64"));

    const amdPaths = sharedMounts(amdReceiver.pod, container);
    assert.ok(
      amdPaths.some(
        (m) =>
          m.mountPath === "/usr/lib/x86_64-linux-gnu" &&
          m.subPath === "image/usr/lib/x86_64-linux-gnu",
      ),
    );
    assert.ok(
      amdPaths.some((m) => m.mountPath === "/usr/lib64" && m.subPath === "image/usr/lib64"),
    );
    assert.ok(!amdPaths.some((m) => m.mountPath === "/usr/lib/aarch64-linux-gnu"));
  }

  assert.throws(() => render(context, selection(context.namespace.name, "ppc64le")), {
    code: "SANDBOX_HARNESS_UNSUPPORTED",
  });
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
    added = generated["syscalls"][1:]
    names = {rule["names"][0] for rule in added}
    assert names == {"unshare", "mount", "pivot_root", "umount2"}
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

test("multi-binding staged Box renders GitHub Git, PR API, static/OAuth2 APIs, gitconfig, and refresh Secret", async () => {
  const { staged, stagedOptions, route, deployment, sourceId, configurationId } =
    await stagedStockFixture();
  const repoSourceId = "src-github-app-1";
  const staticApiSourceId = "src-static-api-1";
  const oauthApiSourceId = "src-oauth-api-1";
  const grant = stagedOptions.kubernetes.stockLauncher!.agentGrants![0]!;
  const multiOptions = {
    ...stagedOptions,
    kubernetes: {
      ...stagedOptions.kubernetes,
      stockLauncher: {
        ...stagedOptions.kubernetes.stockLauncher!,
        agentGrants: [
          {
            ...grant,
            allowRepositoryAccess: true,
            allowManagedApiSources: true,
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
          { host: "api.vendor.example", ports: [443] },
          { host: "oauth.vendor.example", ports: [443] },
        ],
      },
    },
  };
  assert.deepEqual(validateConfiguration(multiOptions), []);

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
  const vendorRoot = {
    subject: "agent" as const,
    host: "api.vendor.example",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "GET" as const, path: "/v1/items" },
  };
  const vendorChild = {
    subject: "agent" as const,
    host: "api.vendor.example",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "POST" as const, path: "/v1/items/create" },
  };
  const oauthSubtree = {
    subject: "agent" as const,
    host: "oauth.vendor.example",
    ports: [{ from: 443, to: 443 }],
    requestPolicy: { type: "http" as const, method: "PATCH" as const, path: "/v2/records/**" },
  };

  const namespaceId = staged.revision.namespaceId;
  const multiDeployment = {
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
      {
        bindingRef: "plugin:vendor:api-key",
        sourceRef: { kind: "credential_source" as const, namespaceId, id: staticApiSourceId },
        consumer: {
          kind: "plugin" as const,
          pluginId: "vendor",
          requirement: "api-key",
          connection: "default",
        },
        projection: {
          environment: "VENDOR_API_KEY",
          presentation: "bearer" as const,
        },
      },
      {
        bindingRef: "plugin:oauth-vendor:oauth",
        sourceRef: { kind: "credential_source" as const, namespaceId, id: oauthApiSourceId },
        consumer: {
          kind: "plugin" as const,
          pluginId: "oauth-vendor",
          requirement: "oauth",
          connection: "default",
        },
        projection: {
          environment: "OAUTH_VENDOR_TOKEN",
          presentation: "bearer" as const,
        },
      },
    ],
    injectionPolicies: [
      deployment.injectionPolicies[0]!,
      { bindingRef: "repository", allowedRequests: [gitInfo, gitUpload, gitReceive, ghPrCreate] },
      { bindingRef: "plugin:vendor:api-key", allowedRequests: [vendorRoot, vendorChild] },
      { bindingRef: "plugin:oauth-vendor:oauth", allowedRequests: [oauthSubtree] },
    ],
    networkAccessPolicy: {
      allowed: [
        { ...route, subject: "agent" as const },
        gitInfo,
        gitUpload,
        gitReceive,
        ghPrCreate,
        ghPublicMeta,
        vendorRoot,
        vendorChild,
        oauthSubtree,
      ],
    },
  };

  assert.equal(staged.revision.harnessAuth?.method, "credential_source");
  const tokenServiceInstanceId = staged.revision.harnessAuth.tokenServiceInstanceId!;
  const multiContext: Context = {
    ...staged,
    revision: {
      ...staged.revision,
      credentialDeployment: multiDeployment,
      credentialSources: [
        { sourceId, sourceType: "static", tokenServiceInstanceId },
        { sourceId: repoSourceId, sourceType: "github-app-installation", tokenServiceInstanceId },
        { sourceId: staticApiSourceId, sourceType: "static", tokenServiceInstanceId },
        { sourceId: oauthApiSourceId, sourceType: "oauth2-refresh-token", tokenServiceInstanceId },
      ],
    },
    requirements: {
      ...staged.requirements,
      environment: [
        ...staged.requirements.environment,
        { name: "GITHUB_TOKEN", value: "should-be-stripped" },
        { name: "VENDOR_API_KEY", value: "should-be-stripped" },
        { name: "OAUTH_VENDOR_TOKEN", value: "should-be-stripped" },
      ],
    },
  };

  const { pod, workload, data } = render(multiContext, multiOptions);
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
  assert.ok(toml.includes("[egress.api_0]"));
  // Prefix-overlapping destinations within one binding collapse to the covering prefix.
  assert.ok(toml.includes('destinations = ["api.vendor.example:443/v1/items"]'));
  assert.ok(toml.includes('secret.ref = "env://VENDOR_API_KEY"'));
  assert.ok(toml.includes("[egress.api_1]"));
  assert.ok(toml.includes('destinations = ["oauth.vendor.example:443/v2/records"]'));
  assert.ok(toml.includes('secret.ref = "credsd://api_1"'));
  assert.ok(toml.includes('secret.env = "OAUTH_VENDOR_TOKEN"'));
  assert.ok(toml.includes('"/usr/bin/git"'));
  assert.ok(toml.includes('"/usr/local/bin/gh"'));
  assert.ok(toml.includes('"/usr/bin/curl"'));
  assert.ok(toml.includes('secret.prefix = "token "'));
  assert.ok(toml.includes("[agent.env]"));
  assert.ok(toml.includes('GIT_CONFIG_GLOBAL = "/home/node/tmp/gitconfig"'));
  assert.ok(toml.includes('GH_CONFIG_DIR = "/home/node/tmp/gh"'));
  assert.ok(toml.includes('TMPDIR = "/home/node/tmp"'));
  assert.doesNotMatch(toml, /strands-material|strands-release|strands-refresh/u);

  // Policy includes exact routes, public GET /repos/acme/app, /** subtree predicate,
  // admitted host tool spawns (git/gh/curl), and read-only OCE skills.
  assert.ok(
    policy.includes(
      'context.input.method == "POST" && context.input.path == "/repos/acme/app/pulls"',
    ),
  );
  assert.ok(
    policy.includes('context.input.method == "GET" && context.input.path == "/repos/acme/app"'),
  );
  assert.ok(
    policy.includes('context.input.method == "POST" && context.input.path == "/v1/items/create"'),
  );
  assert.ok(
    policy.includes(
      '(context.input.path == "/v2/records" || context.input.path like "/v2/records/*")',
    ),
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
  assert.equal(workload.environment.VENDOR_API_KEY, undefined);
  assert.equal(workload.environment.OAUTH_VENDOR_TOKEN, undefined);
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
      {
        sourceId: staticApiSourceId,
        bindingRef: "plugin:vendor:api-key",
        environment: "VENDOR_API_KEY",
        presentation: "bearer",
        rotating: false,
      },
      {
        sourceId: oauthApiSourceId,
        bindingRef: "plugin:oauth-vendor:oauth",
        environment: "OAUTH_VENDOR_TOKEN",
        presentation: "bearer",
        rotating: true,
        credsd: ["api_1"],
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

test("compileStockRoutes deduplicates trailing-slash equivalent paths without dropping both", () => {
  const { routes } = compileStockRoutes({
    driver: { id: "strands-box-sandbox", implementation: "strands-box" },
    proxyDriverId: "strands-box-sandbox",
    networkAccessPolicy: {
      allowed: [
        {
          subject: "agent",
          host: "api.openai.com",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
        },
        {
          subject: "agent",
          host: "api.vendor.test",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method: "GET", path: "/v1/items" },
        },
        {
          subject: "agent",
          host: "api.vendor.test",
          ports: [{ from: 443, to: 443 }],
          requestPolicy: { type: "http", method: "POST", path: "/v1/items/" },
        },
      ],
    },
    bindings: [
      {
        bindingRef: "model",
        consumer: { kind: "model", target: "responses" },
        sourceRef: { kind: "credential_source", namespaceId: "ns-1", id: "src-model" },
        projection: { environment: "OPENAI_API_KEY", presentation: "bearer" },
      },
      {
        bindingRef: "plugin:vendor:key",
        consumer: { kind: "plugin", pluginId: "vendor", requirement: "key", connection: "default" },
        sourceRef: { kind: "credential_source", namespaceId: "ns-1", id: "src-vendor" },
        projection: { environment: "VENDOR_KEY", presentation: "bearer" },
      },
    ],
    injectionPolicies: [
      {
        bindingRef: "model",
        allowedRequests: [
          {
            subject: "agent",
            host: "api.openai.com",
            ports: [{ from: 443, to: 443 }],
            requestPolicy: { type: "http", method: "POST", path: "/v1/responses" },
          },
        ],
      },
      {
        bindingRef: "plugin:vendor:key",
        allowedRequests: [
          {
            subject: "agent",
            host: "api.vendor.test",
            ports: [{ from: 443, to: 443 }],
            requestPolicy: { type: "http", method: "GET", path: "/v1/items" },
          },
          {
            subject: "agent",
            host: "api.vendor.test",
            ports: [{ from: 443, to: 443 }],
            requestPolicy: { type: "http", method: "POST", path: "/v1/items/" },
          },
        ],
      },
    ],
  });
  const egress = routes.map((r) => r.egress).join("");
  assert.ok(egress.includes('destinations = ["api.vendor.test:443/v1/items"]'));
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
