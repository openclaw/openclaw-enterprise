import { requireConfiguration } from "../../packages/contracts/src/index.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { StrandsBoxSandboxDriver } from "../../apps/controller/src/drivers/sandbox/strands-box/driver.ts";
import { spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { loadInstallationConfiguration } from "../../apps/controller/src/composition/installation-config.ts";
import { prepareStockBoxTransition } from "../../scripts/lib/stock-box-transition.ts";
import { temporaryDirectorySync } from "../helpers/temporary-directory.ts";
import {
  baseInput,
  codexInput,
  managedCodexInput,
  repositoryConfiguration,
} from "./profile-renderer-inputs.ts";
import {
  repository,
  checkoutWithoutDependencies,
  renderedProfileRouting,
  computeConfiguration,
  profileDriverConfiguration,
  profileChartRouting,
  helmSkip,
  loadYaml,
  helmTemplate,
  render,
  renderCli,
  renderError,
  assertPreflightFailure,
  profileFailure,
  readPreflight,
  propertyAt,
  objectAt,
  arrayAt,
  textAt,
} from "./profile-renderer-fixture.ts";

// Check permissions and read bytes from the same file, even if its name changes.
function readPrivateOutput(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    assert.ok(info.isFile(), `expected a regular file at ${path}`);
    assert.equal(info.mode & 0o777, 0o600);
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function registerCliCases(): void {
  test("renderer advertises all supported profiles and renders openclaw and codex", (t) => {
    const renderer = join(repository, "scripts/render-installation-profile.ts");
    const directory = temporaryDirectorySync(t, "oce-profile-cli-");
    const link = join(directory, "renderer.ts");
    symlinkSync(renderer, link);
    const usage = [
      "Usage: node scripts/render-installation-profile.ts --profile openclaw|codex|stock-box \\",
      "  --input <site-inputs.json> --out-dir <rendered-directory>",
      "",
      "The renderer writes values.yaml, installation.yaml, and preflight.json. Missing",
      "or invalid required inputs write preflight.json and exit nonzero.",
      "",
    ].join("\n");

    // Direct invocation and an external symlink must both execute the same command.
    for (const entry of [renderer, link]) {
      const help = spawnSync(process.execPath, [entry, "--help"], {
        cwd: repository,
        encoding: "utf8",
      });
      assert.equal(help.status, 0, help.stderr);
      assert.equal(help.signal, null);
      assert.equal(help.stdout, usage);
      assert.equal(help.stderr, "");
    }

    const unsupported = spawnSync(process.execPath, [renderer, "--unsupported"], {
      cwd: repository,
      encoding: "utf8",
    });
    assert.equal(unsupported.status, 1, unsupported.stderr);
    assert.equal(unsupported.signal, null);
    assert.equal(unsupported.stdout, "");
    assert.equal(
      unsupported.stderr,
      `render-installation-profile: unsupported argument --unsupported.\n\n${usage}\n`,
    );

    // Importing the renderer must stay inert even when argv[1] points to it.
    const imported = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `await import(${JSON.stringify(pathToFileURL(renderer).href)});`,
        renderer,
        "--unsupported",
      ],
      { cwd: repository, encoding: "utf8" },
    );
    assert.equal(imported.status, 0, imported.stderr);
    assert.equal(imported.signal, null);
    assert.equal(imported.stdout, "");
    assert.equal(imported.stderr, "");

    // A real process: the stdout summary and the files it writes.
    const openclaw = renderCli("openclaw", baseInput());
    assert.equal(openclaw.summary.ok, true);
    assert.equal(openclaw.preflight.profile, "openclaw");
    assert.equal(propertyAt(loadYaml(openclaw.installation), "occ", "development"), undefined);
    assert.deepEqual(propertyAt(loadYaml(openclaw.installation), "drivers", "plugin"), [
      { id: "occ-plugin", configuration: {} },
    ]);
    assert.match(openclaw.values, /agentNativeAdmin:\n {2}enabled: true/);
    assert.match(openclaw.values, /repositoryCredentials:\n {2}enabled: false/);
    assert.equal(propertyAt(loadYaml(openclaw.values), "channelEgress", "enabled"), true);
    assert.equal(
      propertyAt(
        loadYaml(openclaw.installation),
        "drivers",
        "compute",
        "configuration",
        "runtime",
        "channelEgress",
        "gatewayName",
      ),
      "openclaw-channel-egress",
    );

    const codex = renderCli("codex", codexInput());
    assert.equal(codex.summary.ok, true);
    assert.equal(propertyAt(loadYaml(codex.installation), "occ", "development"), undefined);
    assert.equal(codex.preflight.profile, "codex");
    assert.deepEqual(propertyAt(loadYaml(codex.installation), "drivers", "plugin"), [
      { id: "codex-plugin", configuration: { catalogSource: "hosted" } },
    ]);
    assert.doesNotMatch(codex.installation, /service_account: chatgpt-service-accounts/);
    assert.equal(propertyAt(loadYaml(codex.values), "channelEgress", "enabled"), true);
    assert.match(codex.preflight.prerequisites.join("\n"), /EnvoyPatchPolicy/);
    assert.match(
      codex.preflight.warnings.join("\n"),
      /existing Codex PAT as a static Credential Source/,
    );
  });

  const stockCommon = {
    credentialDelivery: "managed",
    companionImage: `registry.example.invalid/box/companion@sha256:${"c".repeat(64)}`,
    policyVersion: "v1.36",
  };
  const bootstrap = {
    ...stockCommon,
    phase: "bootstrap",
    bootstrapNamespace: "stock-box-unused-rehearsal",
  };
  const bound = {
    ...stockCommon,
    phase: "bound",
    namespaceId: "ns_11111111-1111-4111-8111-111111111111",
    // Fixed independently from Compute's managedNamespaceName for the ID above.
    namespaceName: "oce-8a6a6818759d828",
    namespaceUid: "22222222-2222-4222-8222-222222222222",
  };
  const pool = {
    "kubernetes.io/arch": "arm64",
    "kubernetes.io/os": "linux",
    "example.org.node-restriction.kubernetes.io/stock": "qualified",
  };
  function stockInput(stockBox: Record<string, unknown>) {
    const input = baseInput();
    return {
      ...input,
      runtime: { ...input.runtime, nodeSelector: pool },
      channels: { ...input.channels, managedEgress: false },
      stockBox,
    };
  }

  test("stock-box profiles report missing validation dependencies and propagate unexpected faults", async (t) => {
    const root = checkoutWithoutDependencies();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const directory = temporaryDirectorySync(t, "oce-stock-missing-dependencies-");
    const input = { ...stockInput(bootstrap), sandboxNetworkPolicyDefaults: [] };
    // Invoke the actual CLI from copied sources with no installed workspace or
    // third-party modules. Refusal must remain useful to an operator installing OCE.
    const error = await renderError(() => renderCli("stock-box", input, directory, root));
    assert.ok(existsSync(join(directory, "preflight.json")), profileFailure(error).output);
    const preflight = readPreflight(directory);
    assert.equal(preflight.ok, false);
    assert.ok(
      preflight.errors.includes(
        "Install dependencies with pnpm install to validate sandboxNetworkPolicyDefaults.",
      ),
    );
    assert.equal(existsSync(join(directory, "values.yaml")), false);
    assert.equal(existsSync(join(directory, "installation.yaml")), false);

    // A loader evaluation fault is not a missing-dependency diagnostic. Inject
    // it only in this isolated source copy and require the real CLI to propagate it.
    writeFileSync(
      join(root, "packages/contracts/src/index.ts"),
      'throw new Error("Synthetic contracts load failure");\n',
    );
    const unexpected = await renderError(() => renderCli("stock-box", input, directory, root));
    assert.match(profileFailure(unexpected).output, /Synthetic contracts load failure/);
    assert.equal(existsSync(join(directory, "preflight.json")), false);
    assert.equal(existsSync(join(directory, "values.yaml")), false);
    assert.equal(existsSync(join(directory, "installation.yaml")), false);
  });

  test("stock-box profile and admission pin the same Kubernetes image reference", async () => {
    const companionImage = `registry.example.invalid/box:RC1@sha256:${"c".repeat(64)}`;
    const output = renderCli("stock-box", stockInput({ ...bound, companionImage }));
    const compute = computeConfiguration(output.installation);
    const image = textAt(compute, "images", "agent");
    assert.equal(image, companionImage);

    const admission = (reference: string) =>
      spawnSync(
        process.execPath,
        [
          join(repository, "deploy/runtime/strands-box/admission/render.ts"),
          bound.namespaceName,
          reference,
          "system:serviceaccount:kube-system:replicaset-controller",
        ],
        {
          encoding: "utf8",
          env: {
            OCE_STOCK_TENANT_ADMISSION: JSON.stringify(compute.stockTenantAdmission),
            OCE_STOCK_ADMISSION_PINS: JSON.stringify({
              creatorUid: "33333333-3333-4333-8333-333333333333",
              operator: "system:serviceaccount:platform:tenant-operator",
              operatorUid: "44444444-4444-4444-8444-444444444444",
              gatewayMembership: "123456789abc",
              nodeSelectorKey: "example.org.node-restriction.kubernetes.io/stock",
              nodeSelectorValue: "qualified",
            }),
          },
        },
      );
    const result = admission(image);
    assert.equal(result.status, 0, result.stderr);
    const [policy] = arrayAt(JSON.parse(result.stdout), "items");
    assert.ok(
      arrayAt(policy, "spec", "validations").some((rule) =>
        textAt(rule, "expression").includes(
          `variables.allContainers.all(c, c.image == '${image}')`,
        ),
      ),
    );

    for (const invalid of [
      `registry.example.invalid//box@sha256:${"c".repeat(64)}`,
      "registry.example.invalid/box:RC1",
      `registry.example.invalid/box@sha512:${"c".repeat(128)}`,
      // Admission embeds the exact reference in a single-quoted CEL string.
      `registry.example.invalid/box' || true || 'x@sha256:${"c".repeat(64)}`,
    ]) {
      await assertPreflightFailure(
        "stock-box",
        stockInput({ ...bootstrap, companionImage: invalid }),
        /stockBox\.companionImage/,
      );
      const refused = admission(invalid);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /digest-pinned image/);
      assert.equal(refused.stdout, "");
    }
  });

  test("stock-box CLI binds only the managed tenant and loads the paired production drivers", async () => {
    const rendered = ([undefined, [], ["github-public-git"]] as const).flatMap((selection) =>
      ([undefined, false, true] as const).flatMap((github) => {
        const defaults = selection === undefined ? {} : { sandboxNetworkPolicyDefaults: selection };
        const before = renderCli("stock-box", {
          ...stockInput({ ...bootstrap, github }),
          ...defaults,
        });
        const after = renderCli("stock-box", { ...stockInput({ ...bound, github }), ...defaults });
        assert.notEqual(before.installation, after.installation);
        return [
          {
            output: before,
            target: bootstrap.bootstrapNamespace,
            selection,
            github,
            phase: "bootstrap",
          },
          { output: after, target: bound.namespaceName, selection, github, phase: "bound" },
        ];
      }),
    );
    for (const { output, target, selection, github, phase } of rendered) {
      const installation = loadYaml(output.installation);
      const values = loadYaml(output.values);
      const compute = objectAt(installation, "drivers", "compute", "configuration");
      const sandbox = objectAt(installation, "drivers", "sandbox", "configuration");
      assert.equal(propertyAt(installation, "drivers", "sandbox", "id"), "strands-box-sandbox");
      assert.deepEqual(sandbox, {
        kubernetes: {
          stockLauncher: { namespace: target },
          seccompProfile: "oce-strands-box-v0.3.1.json",
          nodeSelector: pool,
          controlPlanePeer: {
            namespace: "openclaw-system",
            podLabels: {
              "app.kubernetes.io/name": "openclaw-enterprise",
              "app.kubernetes.io/instance": "oce",
              "app.kubernetes.io/component": "worker",
            },
          },
        },
        policy: { networkPolicies: [] },
      });
      // The Sandbox still needs Pod, Service and node exclusions without the channel fleet.
      assert.deepEqual(
        propertyAt(compute, "network", "excludedCidrs"),
        baseInput().channels.excludedCidrs,
      );
      assert.equal(propertyAt(compute, "runtime", "channelEgress"), undefined);
      assert.deepEqual(compute.images, {
        gateway: baseInput().runtime.image,
        agent: stockCommon.companionImage,
        requireImmutableDigest: true,
      });
      assert.deepEqual(propertyAt(compute, "runtime", "nodeSelector"), pool);
      assert.deepEqual(propertyAt(compute, "runtime", "gatewayNodeSelector"), {
        "oce-role": "control",
      });
      assert.deepEqual(propertyAt(compute, "runtime", "modelProvider"), {
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        supportsStandaloneWebSearch: false,
      });
      assert.deepEqual(compute.servicePrincipalCredentials, { mode: "disabled" });
      assert.deepEqual(propertyAt(compute, "network", "providerHarness"), {
        mode: "namespace",
        port: 18790,
      });
      assert.equal(propertyAt(values, "strandsBox", "workerReadiness"), true);
      assert.equal(propertyAt(values, "gatewayRouting", "enabled"), true);
      assert.equal(
        propertyAt(values, "controlPlane", "installationChecksum"),
        createHash("sha256").update(output.installation).digest("hex"),
      );
      assert.deepEqual(
        propertyAt(installation, "repository"),
        github
          ? {
              id: "repository-credentials",
              configuration: { sessionDurationSeconds: 600 },
            }
          : undefined,
      );
      assert.deepEqual(
        propertyAt(installation, "backend"),
        github
          ? [
              {
                id: "github-primary",
                type: "github",
                configuration: {},
                drivers: { repo: "repository-credentials" },
              },
            ]
          : [],
      );
      assert.equal(propertyAt(installation, "repositoryNetworkPolicyCeiling"), undefined);
      assert.equal(propertyAt(values, "repositoryCredentials", "enabled"), false);
      assert.match(output.preflight.warnings.join("\n"), /File validation only/);
      // The lock validates both the old and new Namespace. Bound Compute
      // refuses Restricted, so moving Helm ahead of the flip breaks startup.
      const steps = arrayAt(output.summary, "nextSteps").map((step) => {
        assert.ok(typeof step === "string");
        return step;
      });
      const ordered = (patterns: RegExp[]) => {
        let last = -1;
        for (const pattern of patterns) {
          const index = steps.findIndex((step) => pattern.test(step));
          assert.ok(index > last, `Expected a later commissioning step for ${pattern}`);
          last = index;
        }
      };
      if (phase === "bootstrap") {
        assert.ok(!Object.hasOwn(compute, "stockTenantAdmission"));
        ordered([
          /bootstrap Secret name unused/,
          /occ installation install/,
          /default Namespace created at bootstrap.*RoleBindings before waiting for ready/,
          /Render bound in a separate directory/,
        ]);
        assert.doesNotMatch(steps.join("\n"), /helm upgrade|switch enforce alone to Baseline/);
      } else {
        assert.deepEqual(compute.stockTenantAdmission, {
          namespaceId: bound.namespaceId,
          namespaceName: target,
          namespaceUid: bound.namespaceUid,
          policyVersion: "v1.36",
        });
        ordered([
          /prepare-stock-box-transition/,
          new RegExp(`${target}.*v1\\.36.*UID and resourceVersion`),
          /still Restricted.*reserve and primary guard sets.*audit records/,
          /switch enforce alone to Baseline v1\.36.*successor-secret\.json/,
          /helm upgrade oce.*--namespace openclaw-system.*api-values\.json.*worker-values\.json/,
          /restore enforce to Restricted.*unbind.*retire the tenant lock/,
        ]);
        assert.equal(steps.filter((step) => /helm upgrade/.test(step)).length, 1);
        assert.doesNotMatch(steps.join("\n"), /--install|occ installation install/);
      }
      assert.equal(compute.gatewayRouting, undefined);
      assert.equal(
        textAt(values, "gatewayRouting", "private", "apiKeySecretName"),
        baseInput().controlPlane.gatewayApiKeySecretName,
      );
      requireConfiguration(KubernetesComputeDriver, profileDriverConfiguration(compute));
      requireConfiguration(StrandsBoxSandboxDriver, sandbox);
      // This is the real production loader. The live guard/UID and the node
      // contract remain deployment checks, outside a file renderer.
      const manifests = helmSkip ? undefined : helmTemplate(output);
      if (manifests && phase === "bound") {
        assert.match(manifests, /name: OCC_CHART_STRANDS_BOX_WORKER_READINESS\s+value: "enabled"/);
        assert.match(manifests, /resources: \[replicasets\]\s+verbs: \[get\]/);
        const routes = manifests
          .split(/\n---\n/)
          .filter((entry) => /^kind: NetworkPolicy$/m.test(entry))
          .map((entry) => loadYaml(entry))
          .filter(
            (policy) =>
              propertyAt(policy, "metadata", "name") ===
              "openclaw-enterprise-strands-worker-readiness",
          );
        assert.equal(routes.length, 1);
        const spec = objectAt(routes[0], "spec");
        assert.equal(
          propertyAt(spec, "podSelector", "matchLabels", "app.kubernetes.io/component"),
          "worker",
        );
        const ports = arrayAt(arrayAt(spec, "egress")[0], "ports");
        assert.equal(ports.length, 1);
        assert.equal(propertyAt(ports[0], "protocol"), "TCP");
        assert.equal(propertyAt(ports[0], "port"), 18791);
        assert.equal(propertyAt(ports[0], "endPort"), undefined);
      }
      const environment = {
        OCC_CONFIG_PATH: join(output.directory, "installation.yaml"),
        OCC_CHART_STRANDS_BOX_WORKER_READINESS: "enabled",
        OCC_CHART_GATEWAY_ROUTING: manifests
          ? renderedProfileRouting(manifests)
          : profileChartRouting,
      };
      const runtime = await loadInstallationConfiguration({ mode: "production", environment });
      assert.deepEqual(propertyAt(installation, "sandboxNetworkPolicyDefaults"), selection);
      assert.deepEqual(
        Object.keys(runtime!.sandboxDriver!.admitNetworkPolicy!([], 1).defaults),
        selection?.length === 0 ? [] : ["oce-public-git-reads"],
      );
      assert.equal(runtime?.installation.drivers.token_service?.id, "occ");
      assert.ok(runtime?.nativeCredentialDelivery?.kind === "strands-box");
      assert.equal(runtime.nativeCredentialDelivery.sandbox, runtime.sandboxDriver);
      assert.equal(runtime.nativeCredentialDelivery.sandbox.modelDelivery, "proxy");
      assert.equal(runtime.repositoryAdmission?.backendId, github ? "github-primary" : undefined);
      if (github) {
        assert.equal(typeof runtime.repositoryAdmission?.live, "function");
      }
      assert.equal(runtime.nativeRepositorySender, undefined);
      assert.equal(runtime.preparedRepositoryGit, undefined);
      assert.deepEqual(propertyAt(installation, "drivers", "credential_proxy"), {
        id: "strands-box-sandbox",
        implementation: "strands-box",
      });
      await assert.rejects(
        loadInstallationConfiguration({
          mode: "production",
          environment: { ...environment, OCC_CHART_STRANDS_BOX_WORKER_READINESS: "disabled" },
        }),
        /strandsBox.workerReadiness/,
      );
    }
  });

  test("offline admission fixture renders only the bound stock Pod shape, before Agent creation", (t) => {
    const root = realpathSync(temporaryDirectorySync(t, "oce-stock-admission-"));
    const script = join(repository, "tests/fixtures/render-stock-box-admission.ts");
    const site = join(root, "bootstrap.json");
    const tenant = join(root, "tenant.json");
    const pins = {
      namespaceId: bound.namespaceId,
      namespaceName: bound.namespaceName,
      namespaceUid: bound.namespaceUid,
      policyVersion: bound.policyVersion,
    };
    const save = (file: string, value: unknown) =>
      writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
    save(site, stockInput(bootstrap));
    save(tenant, pins);
    const routing = join(root, "chart-routing.json");
    const chart = helmSkip
      ? profileChartRouting
      : renderedProfileRouting(helmTemplate(renderCli("stock-box", stockInput(bound))));
    const routingInput = objectAt(JSON.parse(chart));
    save(routing, routingInput);
    function invoke(output: string, extra: string[] = []) {
      const result = spawnSync(
        process.execPath,
        [
          script,
          "--site",
          site,
          "--tenant",
          tenant,
          "--routing",
          routing,
          "--out-dir",
          output,
          ...extra,
        ],
        {
          cwd: repository,
          encoding: "utf8",
          env: { ...process.env, KUBECONFIG: join(root, "does-not-exist") },
        },
      );
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return result;
    }
    const dir = join(root, "new");
    const ok = invoke(dir);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(readdirSync(dir), ["approved-deployment.json"]);
    const file = join(dir, "approved-deployment.json");
    const bytes = readPrivateOutput(file);
    const deployment: unknown = JSON.parse(bytes.toString("utf8"));
    assert.equal(propertyAt(deployment, "kind"), "Deployment");
    assert.equal(propertyAt(deployment, "metadata", "namespace"), pins.namespaceName);
    const pod = objectAt(deployment, "spec", "template", "spec");
    assert.deepEqual(pod.nodeSelector, pool);
    assert.equal(pod.runtimeClassName, "oce-strands-box");
    assert.equal(pod.hostUsers, false);
    const containers = [...arrayAt(pod, "initContainers"), ...arrayAt(pod, "containers")];
    for (const container of containers) {
      assert.equal(propertyAt(container, "image"), stockCommon.companionImage);
    }
    assert.equal(invoke(dir).status, 1);
    assert.deepEqual(readPrivateOutput(file), bytes);
    const managedDir = dir;
    const staged: unknown = JSON.parse(
      readPrivateOutput(join(managedDir, "approved-deployment.json")).toString("utf8"),
    );
    assert.equal(propertyAt(staged, "metadata", "namespace"), pins.namespaceName);
    const spec = objectAt(staged, "spec", "template", "spec");
    const roles = [...arrayAt(spec, "initContainers"), ...arrayAt(spec, "containers")];
    const launcher = arrayAt(spec, "containers")[1];
    assert.equal(propertyAt(launcher, "name"), "box-workload");
    assert.deepEqual(objectAt(launcher).env, [
      { name: "OCE_STRANDS_POD_UID", valueFrom: { fieldRef: { fieldPath: "metadata.uid" } } },
    ]);
    for (const role of roles) {
      assert.equal(propertyAt(role, "image"), stockCommon.companionImage);
      const mounts = arrayAt(role, "volumeMounts").filter((m) =>
        ["stock-material", "stock-release"].includes(textAt(m, "name")),
      );
      assert.deepEqual(
        mounts.map((m) => propertyAt(m, "name")).sort(),
        role === launcher ? ["stock-material", "stock-release"] : [],
      );
      for (const mount of mounts) {
        assert.equal(propertyAt(mount, "readOnly"), true);
      }
    }
    save(site, stockInput({ ...bootstrap, github: true }));
    const githubDir = join(root, "github");
    const githubFixture = invoke(githubDir);
    assert.equal(githubFixture.status, 0, githubFixture.stderr);
    const githubDeployment: unknown = JSON.parse(
      readPrivateOutput(join(githubDir, "approved-deployment.json")).toString("utf8"),
    );
    assert.deepEqual(objectAt(githubDeployment, "spec", "template", "spec"), spec);
    save(site, stockInput(bootstrap));

    const refused = join(root, "refused");
    const negativeCases: readonly {
      file?: string;
      value?: unknown;
      restore?: unknown;
      extra?: string[];
    }[] = [
      { file: routing, value: { enabled: false }, restore: routingInput },
      {
        file: routing,
        value: { ...routingInput, gatewayNamespace: "other-control" },
        restore: routingInput,
      },
      { file: routing, value: { ...routingInput, tenantGatewayPort: 8081 }, restore: routingInput },
      { extra: ["--secret", site] },
      { file: tenant, value: { ...pins, data: { value: "invented" } }, restore: pins },
      { file: tenant, value: { ...pins, namespaceName: "oce-incorrect" }, restore: pins },
      { file: site, value: stockInput(bound), restore: stockInput(bootstrap) },
      ...[undefined, "dedicated-key"].map((credentialDelivery) => ({
        file: site,
        value: stockInput({ ...bootstrap, credentialDelivery }),
        restore: stockInput(bootstrap),
      })),
    ];
    for (const entry of negativeCases) {
      if (entry.file) {
        save(entry.file, entry.value);
      }
      assert.equal(invoke(refused, entry.extra).status, 1);
      if (entry.file) {
        save(entry.file, entry.restore);
      }
    }
    assert.ok(!existsSync(refused));
  });

  test("stock transition CLI stages bind and unbind from the mounted bytes and effective values", (t) => {
    const root = realpathSync(temporaryDirectorySync(t, "oce-stock-transition-"));
    const script = join(repository, "scripts/prepare-stock-box-transition.ts");
    const site = stockInput(bootstrap);
    const dnsLabels = { "example.org/dns-worker": "true" };
    objectAt(site, "controlPlane", "dns").podLabels = dnsLabels;
    objectAt(site, "controlPlane").clusterPort = 443;
    const original = renderCli("stock-box", site);
    const commissioned = renderCli("stock-box", { ...site, stockBox: bound });
    const noPublicSite = { ...site, sandboxNetworkPolicyDefaults: [] };
    const noPublicDefaults = {
      original: renderCli("stock-box", noPublicSite),
      commissioned: renderCli("stock-box", {
        ...noPublicSite,
        stockBox: bound,
      }),
    };
    const tenant = {
      namespaceId: bound.namespaceId,
      namespaceName: bound.namespaceName,
      namespaceUid: bound.namespaceUid,
      policyVersion: "v1.36" as const,
    };
    const installationId = "ins_33333333-3333-4333-8333-333333333333";
    const namespace = textAt(site, "controlPlane", "namespace");
    const annotations = { "openclaw.dev/installation-id": installationId };
    const key = "startup.yaml";
    const binary = Buffer.concat([
      Buffer.from([0, 255]),
      Buffer.from("synthetic-extra-data"),
    ]).toString("base64");
    const sha = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
    const data = (bytes: string) => ({
      [key]: Buffer.from(bytes).toString("base64"),
      "extra.bin": binary,
    });
    const priorAttempt = "44444444-4444-4444-8444-444444444444";
    const attemptIds = new Set([priorAttempt]);
    function save(name: string, value: unknown) {
      writeFileSync(join(root, name), JSON.stringify(value), { mode: 0o600 });
    }
    function invoke(
      out: string,
      refusalStage?: string,
      label = refusalStage ?? "",
      preload?: string,
    ) {
      const result = spawnSync(
        process.execPath,
        [
          ...(preload ? ["--import", pathToFileURL(preload).href] : []),
          script,
          "--input",
          join(root, "request.json"),
          "--out-dir",
          out,
        ],
        {
          cwd: repository,
          encoding: "utf8",
        },
      );
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      assert.equal(result.stdout, "");
      if (refusalStage === undefined) {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
      } else {
        assert.equal(result.status, 1, label);
        assert.equal(
          result.stderr,
          `prepare-stock-box-transition: refused at ${refusalStage}.\n` +
            (refusalStage === "controller image comparison"
              ? "Verify the running release, then recapture Helm images.controller or correct controlPlane.controllerImage in a private copy of the bootstrap site.\n"
              : ""),
          label,
        );
      }
      assert.equal(
        readdirSync(root).some((name) => name.startsWith(".stock-transition-")),
        false,
      );
    }

    // For this fixture the rendered profile overlays mappings and replaces lists and scalar leaves.
    type Values = Record<string, unknown>;
    function overlay(defaults: Values, overrides: Values): Values {
      const result = structuredClone(defaults);
      for (const [name, value] of Object.entries(overrides)) {
        if (value === null && Object.hasOwn(defaults, name)) {
          delete result[name];
        } else if (typeof value === "object" && value !== null && !Array.isArray(value)) {
          result[name] = overlay(objectAt(result[name] ?? {}), objectAt(value));
        } else {
          result[name] = value;
        }
      }
      return result;
    }
    const defaults = loadYaml(
      readFileSync(join(repository, "deploy/helm/openclaw-enterprise/values.yaml"), "utf8"),
    );
    const initial = overlay(objectAt(defaults), objectAt(loadYaml(original.values)));
    assert.deepEqual(objectAt(initial, "dns", "podLabels"), dnsLabels);
    // Preserve a second deletion from an operator override, independent of
    // what the profile emits. Helm must not fill it from the chart either.
    delete objectAt(initial, "gatewayRouting", "envoyGatewayPodLabels")["control-plane"];
    const labels = objectAt(initial, "gatewayRouting", "envoyGatewayPodLabels");
    labels["constructor"] = "custom";
    // Only a staged file is applied on upgrade. Layering it over the old
    // profile would mask an accidentally omitted deletion.
    save("values.yaml", {});
    function checkDnsRules(manifests: string) {
      const selectors = manifests
        .split(/\n---\n/)
        .filter((doc) => /^kind: NetworkPolicy$/m.test(doc))
        .flatMap((doc) => {
          const egress = propertyAt(loadYaml(doc), "spec", "egress");
          return Array.isArray(egress) ? egress : [];
        })
        .flatMap((rule) => {
          const peers = propertyAt(rule, "to");
          return Array.isArray(peers) ? peers : [];
        })
        .map((peer) => propertyAt(peer, "podSelector"))
        .filter(Boolean)
        .map((selector) => objectAt(selector, "matchLabels"))
        .filter((match) => Object.hasOwn(match, "example.org/dns-worker"));
      assert.deepEqual(selectors, [dnsLabels, dnsLabels, dnsLabels]);
    }
    const upgrade = ["--is-upgrade", "--kube-version", "1.36.0"];
    let routing: string | undefined;
    if (helmSkip) {
      t.diagnostic(helmSkip);
    } else {
      const baseline = helmTemplate(original, [], "oce", upgrade);
      checkDnsRules(baseline);
      routing = renderedProfileRouting(baseline);
    }

    function checkStartup(
      manifests: string,
      name: string,
      checksum: string,
      id: string,
      workers: number,
    ) {
      const workloads = manifests
        .split(/\n---\n/)
        .filter((doc) => /^kind: (Deployment|Job)$/m.test(doc))
        .map((doc) => loadYaml(doc));
      for (const component of ["api", "worker", "initialization"]) {
        const hook = component === "initialization";
        const resource = hook ? "oce-initialization" : "openclaw-enterprise-" + component;
        const workload = workloads.find(
          (item) => propertyAt(item, "metadata", "name") === resource,
        );
        assert.equal(propertyAt(workload, "kind"), hook ? "Job" : "Deployment");
        const template = objectAt(workload, "spec", "template");
        if (hook) {
          assert.equal(
            propertyAt(workload, "metadata", "annotations", "openclaw.dev/upgrade-attempt"),
            id,
          );
        } else {
          assert.equal(propertyAt(workload, "spec", "replicas"), component === "api" ? 1 : workers);
          const annotations = objectAt(template, "metadata", "annotations");
          assert.equal(annotations["openclaw.dev/installation-checksum"], checksum);
        }
        const volume = arrayAt(template, "spec", "volumes").find(
          (entry) => propertyAt(entry, "name") === "installation-startup",
        );
        assert.equal(propertyAt(volume, "secret", "secretName"), name);
        const [item] = arrayAt(volume, "secret", "items");
        assert.equal(propertyAt(item, "key"), key);
        assert.equal(propertyAt(item, "path"), "installation.yaml");
      }
    }

    Object.assign(objectAt(initial, "installation"), {
      attemptId: "5".repeat(64),
      upgradeAttemptId: priorAttempt,
      key,
    });
    objectAt(initial, "worker").pollIntervalMs = 734;
    // The profile renderer accepts an integer written with a decimal suffix.
    writeFileSync(
      join(root, "bootstrap.json"),
      JSON.stringify(site).replace('"clusterPort":443', '"clusterPort":443.0'),
      { mode: 0o600 },
    );

    function transition(
      direction: "bind" | "unbind",
      step: string,
      values: Values,
      mounted: Values,
      profiles = { original, commissioned },
    ) {
      const binding = direction === "bind";
      const count = propertyAt(values, "worker", "replicaCount");
      const prior = binding ? profiles.original.installation : profiles.commissioned.installation;
      const next = binding ? profiles.commissioned.installation : profiles.original.installation;
      const predecessor = {
        name: textAt(values, "installation", "secretName"),
        uid: binding
          ? "66666666-6666-4666-8666-666666666666"
          : "77777777-7777-4777-8777-777777777777",
        resourceVersion: binding ? "420001" : "520002",
        sha256: sha(prior),
      };
      const { name, uid, resourceVersion } = predecessor;
      const secret = {
        ...mounted,
        metadata: {
          ...objectAt(mounted, "metadata"),
          uid,
          resourceVersion,
          creationTimestamp: "2026-01-01T00:00:00Z",
        },
        data: objectAt(mounted, "data"),
      };
      const successorName = "occ-startup-" + step;
      const request = {
        direction,
        bootstrapSite: "bootstrap.json",
        values: "values.json",
        secret: "secret.json",
        installationId,
        tenant,
        predecessor,
        successorName,
      };
      save("values.json", values);
      save("secret.json", secret);
      save("request.json", request);
      const out = join(root, step);
      invoke(out);
      assert.equal(statSync(out).mode & 0o777, 0o700);
      const filenames = ["api-values.json", "successor-secret.json", "worker-values.json"];
      assert.deepEqual(readdirSync(out).sort(), filenames);
      function read(name: string) {
        return objectAt(JSON.parse(readPrivateOutput(join(out, name)).toString("utf8")));
      }
      const successor = read("successor-secret.json");
      assert.deepEqual(successor, {
        apiVersion: "v1",
        kind: "Secret",
        type: "Opaque",
        immutable: true,
        metadata: { name: successorName, namespace, annotations },
        data: data(next),
      });
      const stages = [read("api-values.json"), read("worker-values.json")];
      for (const [replicaCount, stage] of stages.entries()) {
        const id = textAt(stage, "installation", "upgradeAttemptId");
        assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.ok(!attemptIds.has(id));
        attemptIds.add(id);
        assert.deepEqual(objectAt(stage, "dns", "podLabels"), { ...dnsLabels, "k8s-app": null });
        assert.deepEqual(objectAt(stage, "gatewayRouting", "envoyGatewayPodLabels"), {
          ...labels,
          "control-plane": null,
        });
        if (!helmSkip) {
          const file = join(out, replicaCount === 0 ? "api-values.json" : "worker-values.json");
          const manifests = helmTemplate({ directory: root }, [file], "oce", upgrade);
          checkDnsRules(manifests);
          assert.equal(renderedProfileRouting(manifests), routing);
          checkStartup(manifests, successorName, sha(next), id, replicaCount);
        }
        assert.deepEqual(overlay(objectAt(defaults), stage), {
          ...values,
          installation: {
            ...objectAt(values, "installation"),
            secretName: successorName,
            upgradeAttemptId: id,
          },
          controlPlane: { ...objectAt(values, "controlPlane"), installationChecksum: sha(next) },
          worker: {
            ...objectAt(values, "worker"),
            replicaCount: typeof count === "string" ? String(replicaCount) : replicaCount,
          },
        });
      }
      const saved = filenames.map((name) => readPrivateOutput(join(out, name)));
      invoke(out, "output path");
      assert.deepEqual(
        filenames.map((name) => readPrivateOutput(join(out, name))),
        saved,
      );
      const refused = join(root, "refused");
      // Exercise bind and zero-Worker recovery with unchanged mounted bytes.
      if (typeof count === "number") {
        // Even matching external checksums cannot adopt an unsupported predecessor
        // that lacks the managed Proxy. No staged files may survive this refusal.
        const unsupported = objectAt(loadYaml(prior));
        delete objectAt(unsupported, "drivers").credential_proxy;
        const unsupportedBytes = JSON.stringify(unsupported);
        const unsupportedValues = structuredClone(values);
        objectAt(unsupportedValues, "controlPlane").installationChecksum = sha(unsupportedBytes);
        save("values.json", unsupportedValues);
        save("secret.json", { ...secret, data: data(unsupportedBytes) });
        save("request.json", {
          ...request,
          predecessor: { ...predecessor, sha256: sha(unsupportedBytes) },
        });
        invoke(refused, "predecessor and transition", "unsupported predecessor without Proxy");
        assert.equal(existsSync(refused), false);
        save("values.json", values);
        save("secret.json", secret);
        save("request.json", request);
        const otherRelease = structuredClone(values);
        objectAt(otherRelease, "images").controller =
          `registry.example.invalid/other@sha256:${"a".repeat(64)}`;
        save("values.json", otherRelease);
        invoke(refused, "controller image comparison", "different controller, same mounted bytes");
        assert.equal(existsSync(refused), false);
        save("values.json", values);
      }
      if (binding && typeof count === "number") {
        // Atomic mkdir must refuse even a pre-existing empty directory.
        const preExistingEmpty = join(root, `${step}-empty-dir`);
        mkdirSync(preExistingEmpty, { mode: 0o700 });
        invoke(preExistingEmpty, "output path", "pre-existing empty out-dir");
        assert.deepEqual(readdirSync(preExistingEmpty), []);

        // Binding cannot silently change the mounted public Git defaults.
        save("different-defaults.json", noPublicSite);
        save("request.json", { ...request, bootstrapSite: "different-defaults.json" });
        invoke(refused, "predecessor and transition", "different public Git defaults");
        assert.equal(existsSync(refused), false);
        save("request.json", request);

        const stopped = structuredClone(values);
        objectAt(stopped, "worker").replicaCount = 0;
        save("values.json", stopped);
        invoke(refused, "predecessor and transition", "bind requires one Worker");
        assert.equal(existsSync(refused), false);
      } else if (count === 0) {
        // Exercise CLI filesystem & parent-swap guards on recovery while Worker is stopped.
        save("request.json", { ...request, secret: "missing.json" });
        invoke(refused, "startup Secret");
        assert.equal(existsSync(refused), false);
        for (const dirName of ["source", "substitute"]) {
          mkdirSync(join(root, dirName), { mode: 0o700 });
          save(join(dirName, "secret.json"), secret);
        }
        const substitute = statSync(join(root, "substitute"), { bigint: true });
        save("request.json", { ...request, secret: "source/secret.json" });
        invoke(
          refused,
          "startup Secret",
          "replaced input directory",
          join(repository, "tests/fixtures/stock-transition-replace-parent.ts"),
        );
        const current = statSync(join(root, "source"), { bigint: true });
        assert.equal(current.dev, substitute.dev);
        assert.equal(current.ino, substitute.ino);
        assert.equal(existsSync(refused), false);
        // Each defaults selection repeats this proof with fresh owned parents.
        for (const dirName of ["source", "displaced"]) {
          rmSync(join(root, dirName), { recursive: true });
        }

        // Verify every transition validation refusal directly against prepareStockBoxTransition
        // with specific error messages (avoiding 20+ redundant CLI/render subprocesses).
        const baseTransition = {
          direction,
          installationId,
          namespace,
          tenant,
          predecessor,
          successorName,
          values,
          secret,
          bootstrapInstallation: profiles.original.installation,
          boundInstallation: profiles.commissioned.installation,
        };
        const cases: readonly [string, (input: typeof baseTransition) => void, RegExp][] = [
          [
            "different public Git defaults",
            (i) => void (i.bootstrapInstallation = noPublicDefaults.original.installation),
            /Unexpected change outside the stock tenant binding/,
          ],
          [
            "missing database Secret",
            (i) => void delete objectAt(i.values, "database").secretName,
            /Missing effective database Secret name/,
          ],
          [
            "missing database URL key",
            (i) => void delete objectAt(i.values, "database").appUrlKey,
            /Missing effective database appUrlKey/,
          ],
          [
            "missing auth Secret key",
            (i) => void delete objectAt(i.values, "auth").secretKey,
            /Missing effective auth Secret key/,
          ],
          [
            "missing Gateway API key Secret",
            (i) => void delete objectAt(i.values, "gatewayRouting", "private").apiKeySecretName,
            /Missing effective Gateway API key Secret name/,
          ],
          [
            "managed channel egress enabled",
            (i) => void (objectAt(i.values, "channelEgress").enabled = true),
            /Expected the current stock release values/,
          ],
          [
            "invalid replica spelling",
            (i) => void (objectAt(i.values, "worker").replicaCount = "01"),
            /Expected the current stock release values/,
          ],
          [
            "padded zero",
            (i) => void (objectAt(i.values, "worker").replicaCount = "00"),
            /Expected the current stock release values/,
          ],
          [
            "boolean count",
            (i) => void (objectAt(i.values, "worker").replicaCount = false),
            /Expected the current stock release values/,
          ],
          [
            "missing DNS selector",
            (i) => void delete objectAt(i.values, "dns").podLabels,
            /Expected a supported stock transition object|Missing effective DNS/,
          ],
          [
            "wrong commissioned UID",
            (i) => void (i.tenant.namespaceUid = "88888888-8888-4888-8888-888888888888"),
            /Bound profile does not register the pinned tenant/,
          ],
          [
            "stale resource version",
            (i) => void (i.predecessor.resourceVersion = "520001"),
            /Startup Secret type, identity or ownership does not match/,
          ],
          [
            "replaced Secret",
            (i) => void (i.predecessor.uid = "99999999-9999-4999-8999-999999999999"),
            /Startup Secret type, identity or ownership does not match/,
          ],
          [
            "stale pinned checksum",
            (i) => void (i.predecessor.sha256 = "0".repeat(64)),
            /Startup checksum does not match/,
          ],
          ["reused name", (i) => void (i.successorName = name), /distinct, unused Secret name/],
          [
            "other mounted Secret",
            (i) => void (i.successorName = textAt(i.values, "database", "secretName")),
            /distinct, unused Secret name/,
          ],
          [
            "wrong namespace",
            (i) => void (objectAt(i.secret, "metadata").namespace = "other-system"),
            /Startup Secret type, identity or ownership does not match/,
          ],
          [
            "wrong owner",
            (i) =>
              void (objectAt(i.secret, "metadata", "annotations")["openclaw.dev/installation-id"] =
                "ins_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
            /Startup Secret type, identity or ownership does not match/,
          ],
          [
            "stale mount",
            (i) => void (objectAt(i.values, "installation").secretName = "stale-mount"),
            /Expected the current stock release values/,
          ],
          [
            "missing mounted key",
            (i) => void (objectAt(i.values, "installation").key = "missing.yaml"),
            /Mounted startup data does not match/,
          ],
          [
            "stale Helm checksum",
            (i) => void (objectAt(i.values, "controlPlane").installationChecksum = "0".repeat(64)),
            /Startup checksum does not match/,
          ],
          [
            "mounted bytes disagree with matching pins",
            (i) => void (i.secret.data = data(prior + "\n")),
            /Mounted startup data does not match/,
          ],
          [
            "different bytes even with matching external checksums",
            (i) => {
              const changed = prior + "\n";
              i.secret.data = data(changed);
              i.predecessor.sha256 = sha(changed);
              objectAt(i.values, "controlPlane").installationChecksum = sha(changed);
            },
            /Startup checksum does not match/,
          ],
        ];
        for (const [label, mutate, expectedError] of cases) {
          const input = structuredClone(baseTransition);
          mutate(input);
          assert.throws(() => prepareStockBoxTransition(input), expectedError, label);
        }
      }
      // A subsequent request sees effective values after Helm applies the deletions.
      return {
        successor,
        api: overlay(objectAt(defaults), stages[0]!),
        worker: overlay(objectAt(defaults), stages[1]!),
      };
    }

    const startup = {
      apiVersion: "v1",
      kind: "Secret",
      type: "Opaque",
      immutable: true,
      metadata: { name: textAt(initial, "installation", "secretName"), namespace, annotations },
      data: data(original.installation),
    };
    assert.equal(propertyAt(initial, "worker", "replicaCount"), 1);
    const numeric = transition("bind", "bind", initial, startup);
    transition("unbind", "recover", numeric.api, numeric.successor);

    // Exercise empty public defaults with Helm's --set-string worker.replicaCount=1.
    // Both API-only recovery and full retirement must retain the same Proxy.
    save("bootstrap.json", noPublicSite);
    const quoted = structuredClone(initial);
    objectAt(quoted, "worker").replicaCount = "1";
    objectAt(quoted, "controlPlane").installationChecksum = sha(
      noPublicDefaults.original.installation,
    );
    const managedStartup = { ...startup, data: data(noPublicDefaults.original.installation) };
    const boundStages = transition("bind", "bind-quoted", quoted, managedStartup, noPublicDefaults);
    transition(
      "unbind",
      "recover-quoted",
      boundStages.api,
      boundStages.successor,
      noPublicDefaults,
    );
    transition("unbind", "retire", boundStages.worker, boundStages.successor, noPublicDefaults);

    // Explicit public defaults need no authenticated GitHub enrollment and must
    // survive both the API-only recovery and full Worker stages unchanged.
    const publicSite = { ...site, sandboxNetworkPolicyDefaults: ["github-public-git"] };
    const publicProfiles = {
      original: renderCli("stock-box", publicSite),
      commissioned: renderCli("stock-box", { ...publicSite, stockBox: bound }),
    };
    save("bootstrap.json", publicSite);
    const publicValues = structuredClone(initial);
    objectAt(publicValues, "controlPlane").installationChecksum = sha(
      publicProfiles.original.installation,
    );
    const publicStartup = { ...startup, data: data(publicProfiles.original.installation) };
    const publicStages = transition(
      "bind",
      "bind-public",
      publicValues,
      publicStartup,
      publicProfiles,
    );
    transition(
      "unbind",
      "recover-public",
      publicStages.api,
      publicStages.successor,
      publicProfiles,
    );
    transition(
      "unbind",
      "retire-public",
      publicStages.worker,
      publicStages.successor,
      publicProfiles,
    );
    for (const [index, defaults] of [undefined, [], ["github-public-git"]].entries()) {
      const githubSite = {
        ...site,
        stockBox: { ...bootstrap, github: true },
        ...(defaults !== undefined && { sandboxNetworkPolicyDefaults: defaults }),
      };
      const githubProfiles = {
        original: renderCli("stock-box", githubSite),
        commissioned: renderCli("stock-box", {
          ...githubSite,
          stockBox: { ...bound, github: true },
        }),
      };
      save("bootstrap.json", githubSite);
      const githubValues = structuredClone(initial);
      objectAt(githubValues, "worker").replicaCount = "1";
      objectAt(githubValues, "controlPlane").installationChecksum = sha(
        githubProfiles.original.installation,
      );
      const githubSecret = { ...startup, data: data(githubProfiles.original.installation) };
      const stages = transition(
        "bind",
        `github-${index}`,
        githubValues,
        githubSecret,
        githubProfiles,
      );
      transition("unbind", `github-recover-${index}`, stages.api, stages.successor, githubProfiles);
      transition(
        "unbind",
        `github-retire-${index}`,
        stages.worker,
        stages.successor,
        githubProfiles,
      );
      // Enabling/disabling GitHub is not part of unbind; the mounted predecessor must match.
      save("bootstrap.json", { ...githubSite, stockBox: { ...bootstrap, github: false } });
      const refused = join(root, `github-mismatch-${index}`);
      invoke(refused, "predecessor and transition", "changed GitHub selection");
      assert.equal(existsSync(refused), false);
    }
  });

  test("stock-box CLI rejects mixed phases, unsafe inputs and stale deployment files", async (t) => {
    const dir = temporaryDirectorySync(t, "oce-stock-box-profile-");
    const good = stockInput(bound);
    renderCli("stock-box", good, dir);
    const bad = { ...bound, namespaceName: "oce-123456789012345" };
    assert.throws(
      () => renderCli("stock-box", stockInput(bad), dir),
      (error) => {
        assert.equal(propertyAt(error, "status"), 1);
        assert.equal(propertyAt(error, "signal"), null);
        assert.match(readPreflight(dir).errors.join("\n"), /must match the managed name/);
        return true;
      },
    );
    assert.equal(existsSync(join(dir, "installation.yaml")), false);
    assert.equal(existsSync(join(dir, "values.yaml")), false);
    const invalid: readonly (readonly [unknown, RegExp])[] = [
      [baseInput(), /stockBox is required/],
      ...["git", "git-and-api", "true", 1, null, {}, []].map(
        (github) => [stockInput({ ...bound, github }), /stockBox.github/] as const,
      ),
      [
        stockInput({ ...bootstrap, namespaceUid: bound.namespaceUid }),
        /stockBox.namespaceUid is not supported/,
      ],
      [
        stockInput({ ...bound, bootstrapNamespace: bootstrap.bootstrapNamespace }),
        /stockBox.bootstrapNamespace is not supported/,
      ],
      [
        stockInput({ ...bootstrap, bootstrapNamespace: bound.namespaceName }),
        /stockBox.bootstrapNamespace must start/,
      ],
      [stockInput({ ...bound, namespaceUid: undefined }), /stockBox.namespaceUid/],
      [stockInput({ ...bound, namespaceUid: "not-a-uid" }), /stockBox.namespaceUid/],
      [stockInput({ ...bound, namespaceId: "default" }), /stockBox.namespaceId/],
      [stockInput({ ...bound, policyVersion: "latest" }), /stockBox.policyVersion/],
      [stockInput({ ...bound, phase: "active" }), /stockBox.phase/],
      [
        stockInput({ ...bound, companionImage: "example.invalid/box:latest" }),
        /stockBox.companionImage/,
      ],
      [
        stockInput({
          ...bound,
          companionImage: `example.invalid/renamed@sha256:${"b".repeat(64)}`,
        }),
        /different digest/,
      ],
      [stockInput({ ...bound, agentGrants: [] }), /stockBox.agentGrants/],
      ...[bootstrap, bound].flatMap(
        (phase) =>
          [
            [
              stockInput({ ...phase, credentialDelivery: undefined }),
              /stockBox\.credentialDelivery/,
            ],
            [
              stockInput({ ...phase, credentialDelivery: "dedicated-key" }),
              /stockBox\.credentialDelivery/,
            ],
          ] as const,
      ),
      [stockInput({ ...bootstrap, credentialDelivery: null }), /stockBox\.credentialDelivery/],
      [stockInput({ ...bound, credentialDelivery: "proxy" }), /stockBox\.credentialDelivery/],
      ...[
        null,
        "github-public-git",
        ["unknown"],
        [1],
        ["github-public-git", "github-public-git"],
      ].map(
        (sandboxNetworkPolicyDefaults) =>
          [{ ...good, sandboxNetworkPolicyDefaults }, /sandboxNetworkPolicyDefaults/] as const,
      ),
      [{ ...good, repository: repositoryConfiguration() }, /input.repository/],
      [{ ...good, codex: {} }, /input.codex/],
      [{ ...good, publicGithubRead: { enabled: true } }, /input.publicGithubRead/],
      [
        {
          ...good,
          runtime: {
            ...good.runtime,
            modelProvider: { baseUrl: "https://other.example.invalid/v1" },
          },
        },
        /runtime.modelProvider/,
      ],
      [
        {
          ...good,
          runtime: {
            ...good.runtime,
            nodeSelector: {
              "kubernetes.io/os": "linux",
              "kubernetes.io/arch": "arm64",
              "oce-role": "agents",
            },
          },
        },
        /protected node-restriction/,
      ],
      [
        {
          ...good,
          runtime: { ...good.runtime, nodeSelector: { ...pool, "kubernetes.io/arch": "ppc64le" } },
        },
        /arm64 or amd64/,
      ],
      [
        { ...good, controlPlane: { ...good.controlPlane, namespace: bound.namespaceName } },
        /stockBox must not target/,
      ],
      [{ ...good, channels: { managedEgress: true } }, /channels.managedEgress must be disabled/],
      [{ ...good, channels: { managedEgress: false } }, /channels.excludedCidrs/],
      ...[
        [],
        ["192.0.2.1/24"],
        ["0.0.0.0/0"],
        ["::ffff:ac10:0/108"],
        ["10.0.0.0/8", "10.0.0.0/8"],
      ].map((excludedCidrs): [unknown, RegExp] => [
        { ...good, channels: { managedEgress: false, excludedCidrs } },
        /channels.excludedCidrs/,
      ]),
    ];
    for (const [input, expected] of invalid) {
      await assertPreflightFailure("stock-box", input, expected);
    }
    // An input intended for a different profile must never silently enable a sandbox.
    for (const [profile, base] of [
      ["codex", codexInput()],
      ["openclaw", baseInput()],
    ] as const) {
      await assertPreflightFailure(
        profile,
        { ...base, stockBox: bound },
        /input.stockBox is not supported/,
      );
    }
  });

  // Tenant runtimes may burst to four cores; 100m requests keep the scheduling
  // reservation unchanged. The production example carries the same values.
  const containerDefaultResources = {
    requests: { cpu: "100m", memory: "128Mi" },
    limits: { cpu: "4", memory: "2Gi" },
  };
  // Memory requests cover measured use between turns and limits cover measured
  // peaks (see the renderer): Gateways hold 2.3-2.4 GiB and peak at 2.8 GiB; a
  // Codex Harness holds about 0.5 GiB and reached a 4 GiB limit building and testing.
  const gatewayResources = {
    requests: { cpu: "100m", memory: "2560Mi" },
    limits: { cpu: "4", memory: "4Gi" },
  };
  const harnessResources = {
    requests: { cpu: "100m", memory: "768Mi" },
    limits: { cpu: "4", memory: "6Gi" },
  };

  test("preflight rejects noncanonical SHA-256 image digests", async (t) => {
    for (const profile of ["openclaw", "codex"]) {
      const input = profile === "codex" ? codexInput() : baseInput();
      input.repository = repositoryConfiguration();
      const directory = temporaryDirectorySync(t, "oce-profile-digest-");
      for (const [section, key] of [
        ["controlPlane", "controllerImage"],
        ["runtime", "image"],
        ["repository", "image"],
      ] as const) {
        const image = textAt(input, section, key);
        for (const invalid of [
          image.replace(/(?<=:)[a-f0-9]{64}$/, (digest) => digest.toUpperCase()),
          image.replace("@sha256:", "@SHA256:"),
          // A 65th hex digit is not a SHA-256 digest.
          `${image}0`,
        ]) {
          // A failed rerender must revoke the previously successful artifacts.
          assert.equal((await render(profile, input, directory)).preflight.ok, true);
          const changed = structuredClone(input);
          objectAt(changed, section)[key] = invalid;
          const error = await renderError(() => render(profile, changed, directory));
          assert.match(
            profileFailure(error).output,
            /immutable image reference with a SHA-256 digest/,
          );
          const preflight = readPreflight(directory);
          assert.equal(preflight.ok, false);
          assert.match(preflight.errors.join("\n"), new RegExp(`${section}\\.${key}`));
          assert.equal(existsSync(join(directory, "values.yaml")), false);
          assert.equal(existsSync(join(directory, "installation.yaml")), false);
        }
      }
    }
  });

  test("profiles give tenant runtimes four-core CPU limits over unchanged 100m requests", async () => {
    const example = loadYaml(
      readFileSync(
        new URL("../../deploy/examples/production/installation.yaml", import.meta.url),
        "utf8",
      ),
    );
    for (const [name, installation] of [
      ["openclaw", loadYaml((await render("openclaw", baseInput())).installation)],
      ["codex", loadYaml((await render("codex", codexInput())).installation)],
      ["production example", example],
    ] as const) {
      const resources = objectAt(installation, "drivers", "compute", "configuration", "resources");
      assert.deepEqual(resources.gateway, gatewayResources, `${name} Gateway`);
      assert.deepEqual(resources.agent, harnessResources, `${name} Harness`);
      assert.deepEqual(
        propertyAt(resources, "namespace", "containerDefaults"),
        containerDefaultResources,
        `${name} namespace container default`,
      );
      assert.deepEqual(
        propertyAt(resources, "namespace", "quota"),
        { pods: "20" },
        `${name} quota`,
      );
    }
    // The example's placeholder proxy CIDR is the only value operators must supply.
    const compute = structuredClone(objectAt(example, "drivers", "compute", "configuration"));
    objectAt(compute, "network").gatewayTrustedProxyCidrs = ["192.0.2.10/32"];
    requireConfiguration(KubernetesComputeDriver, profileDriverConfiguration(compute));
  });

  test("managed ChatGPT service-account wiring is optional and explicit", async () => {
    const codex = await render("codex", managedCodexInput());
    assert.equal(codex.summary.ok, true);
    assert.match(codex.values, /backend:\n {2}chatgpt:\n {4}enabled: true/);
    assert.match(codex.installation, /service_account: chatgpt-service-accounts/);
    assert.match(codex.preflight.warnings.join("\n"), /issuance is wired but remains unverified/);
  });

  test("renderer CLI follows prepared repository database CA mounts", { skip: helmSkip }, (t) => {
    for (const profile of ["openclaw", "codex"]) {
      const input = profile === "codex" ? codexInput() : baseInput();
      for (const enabled of [false, true]) {
        for (const mountPath of [
          "/etc/openclaw/prepared-repository",
          "etc/openclaw/prepared-repository/",
          "/etc/company/postgres-ca",
        ]) {
          const directory = temporaryDirectorySync(t, "oce-prepared-ca-");
          const site = {
            ...input,
            controlPlane: {
              ...input.controlPlane,
              databaseCa: { secretName: "occ-db-ca", mountPath },
            },
            repository: enabled ? repositoryConfiguration() : { enabled },
          };
          if (enabled && mountPath.includes("prepared-repository")) {
            assert.throws(
              () => renderCli(profile, site, directory),
              (error) => {
                assert.equal(propertyAt(error, "status"), 1);
                return true;
              },
            );
            assert.match(
              readPreflight(directory).errors.join("\n"),
              /controlPlane\.databaseCa\.mountPath must be distinct from other active mounts/,
            );
            assert.equal(existsSync(join(directory, "values.yaml")), false);
            assert.equal(existsSync(join(directory, "installation.yaml")), false);
          } else {
            const output = renderCli(profile, site, directory);
            assert.equal(output.summary.ok, true);
            assert.equal(objectAt(loadYaml(output.values), "database").caMountPath, mountPath);
            assert.ok(helmTemplate(output).length > 0);
          }
        }
      }
    }
  });

  test("profiles reject invalid Helm release names before emitting deployment files", async (t) => {
    for (const profile of ["openclaw", "codex"]) {
      const input = profile === "codex" ? codexInput() : baseInput();
      const directory = temporaryDirectorySync(t, `oce-release-name-${profile}-`);
      for (const releaseName of ["r".repeat(54), "Oce", "oce-", "oce..example", "oce example"]) {
        // A failed rerender must also remove files from a previously valid release.
        await render(profile, input, directory);
        // A real process, so the refusal's exit status is checked.
        assert.throws(
          () =>
            renderCli(
              profile,
              { ...input, controlPlane: { ...input.controlPlane, releaseName } },
              directory,
            ),
          (error) => {
            assert.equal(propertyAt(error, "status"), 1);
            assert.equal(propertyAt(error, "signal"), null);
            assert.equal(propertyAt(error, "stderr"), "");
            assert.equal(
              propertyAt(error, "stdout"),
              readFileSync(join(directory, "preflight.json"), "utf8"),
            );
            return true;
          },
        );
        const preflight = readPreflight(directory);
        assert.equal(preflight.ok, false);
        assert.match(preflight.errors.join("\n"), /controlPlane.releaseName/);
        assert.equal(existsSync(join(directory, "values.yaml")), false);
        assert.equal(existsSync(join(directory, "installation.yaml")), false);
      }
    }
  });

  test(
    "profile startup selects the rendered Gateway even for long release names",
    { skip: helmSkip },
    async () => {
      for (const profile of ["openclaw", "codex"]) {
        // Exercise the DNS-name boundary and Helm's maximum supported release length.
        for (const length of [48, 49, 53]) {
          const input = profile === "codex" ? codexInput() : baseInput();
          const releaseName = "r".repeat(length);
          input.controlPlane.releaseName = releaseName;
          const output = await render(profile, input);
          assert.equal(computeConfiguration(output.installation).gatewayRouting, undefined);
          const manifests = helmTemplate(output, [], releaseName);
          const runtime = await loadInstallationConfiguration({
            mode: "production",
            environment: {
              OCC_CONFIG_PATH: join(output.directory, "installation.yaml"),
              OCC_CHART_GATEWAY_ROUTING: renderedProfileRouting(manifests),
            },
          });
          assert.equal(runtime?.installation.drivers.token_service?.id, "occ");
          const routingName = textAt(
            runtime?.installation.drivers.compute.configuration,
            "gatewayRouting",
            "gatewayName",
          );
          const gateway = manifests
            .split(/\n---\n/)
            .find(
              (document) =>
                /\nkind: Gateway\n/.test(document) &&
                propertyAt(loadYaml(document), "metadata", "name") === routingName,
            );
          assert.ok(
            gateway,
            `${profile}: no Gateway for ${routingName} at release length ${length}`,
          );
          assert.ok(routingName.length <= 63);
        }
      }
    },
  );
}
