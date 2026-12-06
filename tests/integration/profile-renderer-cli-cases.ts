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
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { loadInstallationConfiguration } from "../../apps/controller/src/composition/installation-config.ts";
import { temporaryDirectorySync } from "../helpers/temporary-directory.ts";
import {
  baseInput,
  codexInput,
  managedCodexInput,
  repositoryConfiguration,
} from "./profile-renderer-inputs.ts";
import {
  repository,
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
    assert.equal(codex.preflight.profile, "codex");
    assert.deepEqual(propertyAt(loadYaml(codex.installation), "drivers", "plugin"), [
      { id: "codex-plugin", configuration: { catalogSource: "hosted" } },
    ]);
    assert.doesNotMatch(codex.installation, /service_account: chatgpt-service-accounts/);
    assert.equal(propertyAt(loadYaml(codex.values), "channelEgress", "enabled"), true);
    assert.match(codex.preflight.prerequisites.join("\n"), /EnvoyPatchPolicy/);
    assert.match(codex.preflight.warnings.join("\n"), /existing codex_pat token/);
  });

  const stockCommon = {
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
      channels: { managedEgress: false },
      stockBox,
    };
  }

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
          join(repository, "deploy/runtime/strands-box/admission/render.mjs"),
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
    const before = renderCli("stock-box", stockInput(bootstrap));
    const after = renderCli("stock-box", stockInput(bound));
    for (const [output, target] of [
      [before, bootstrap.bootstrapNamespace],
      [after, bound.namespaceName],
    ] as const) {
      const installation = loadYaml(output.installation);
      const values = loadYaml(output.values);
      const compute = objectAt(installation, "drivers", "compute", "configuration");
      const sandbox = objectAt(installation, "drivers", "sandbox", "configuration");
      assert.equal(propertyAt(installation, "drivers", "sandbox", "id"), "strands-box-sandbox");
      assert.deepEqual(propertyAt(sandbox, "kubernetes", "stockLauncher"), { namespace: target });
      assert.deepEqual(propertyAt(sandbox, "kubernetes", "nodeSelector"), pool);
      assert.deepEqual(propertyAt(sandbox, "kubernetes", "controlPlanePeer"), {
        namespace: "openclaw-system",
        podLabels: {
          "app.kubernetes.io/name": "openclaw-enterprise",
          "app.kubernetes.io/instance": "oce",
          "app.kubernetes.io/component": "worker",
        },
      });
      assert.deepEqual(propertyAt(sandbox, "policy", "network", "endpoints"), [
        { host: "api.openai.com", ports: [443] },
      ]);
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
      assert.equal(propertyAt(installation, "repository"), undefined);
      assert.equal(propertyAt(installation, "drivers", "token_service"), undefined);
      assert.deepEqual(propertyAt(installation, "backend"), []);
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
      if (output === before) {
        assert.ok(!Object.hasOwn(compute, "stockTenantAdmission"));
        ordered([
          /bootstrap Secret name unused/,
          /occ installation install/,
          /default Namespace created at bootstrap.*RoleBindings before waiting for ready/,
          /Render bound in a separate directory/,
        ]);
        assert.doesNotMatch(steps.join("\n"), /helm upgrade|change enforce alone to Baseline/);
      } else {
        assert.deepEqual(compute.stockTenantAdmission, {
          namespaceId: bound.namespaceId,
          namespaceName: target,
          namespaceUid: bound.namespaceUid,
          policyVersion: "v1.36",
        });
        ordered([
          /API is available.*bind the startup Secret/,
          /Prepare bind offline.*prepare-stock-box-transition/,
          /independent freeze.*Reject paused Deployments.*Drain API.*unbound Workers.*managedFields.*server-side apply omission/,
          new RegExp(`${target}.*atomically test that UID and the fresh resourceVersion`),
          /enforce-version, audit-version and warn-version at v1\.36 in one edit.*six Restricted labels/,
          /still Restricted.*prove all three policy\/binding pairs in the primary set.*all three in the independently controlled reserve set.*every serving path.*tenant lock/,
          /change enforce alone to Baseline v1\.36.*Restricted audit and warn at v1\.36/,
          /live stock admission and denial.*create successor-secret/,
          /helm upgrade oce.*--namespace openclaw-system.*api-values.*Worker ReplicaSet at zero/,
          /Recheck the freeze.*worker-values/,
          /Stop Agents.*while bound at Baseline.*Verify absence.*drain API, bound Workers/,
          /restores enforce alone to Restricted.*resourceVersion.*six Restricted labels.*unbound/,
          /retire the tenant lock.*after unbound verification.*before any managed Namespace deletion/,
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
      const environment = {
        OCC_CONFIG_PATH: join(output.directory, "installation.yaml"),
        OCC_CHART_STRANDS_BOX_WORKER_READINESS: "enabled",
        OCC_CHART_GATEWAY_ROUTING: helmSkip
          ? profileChartRouting
          : renderedProfileRouting(helmTemplate(output)),
      };
      assert.ok(await loadInstallationConfiguration({ mode: "production", environment }));
      await assert.rejects(
        loadInstallationConfiguration({
          mode: "production",
          environment: { ...environment, OCC_CHART_STRANDS_BOX_WORKER_READINESS: "disabled" },
        }),
        /strandsBox.workerReadiness/,
      );
    }
    assert.notEqual(before.installation, after.installation);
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
    const box = containers.find((c) => propertyAt(c, "name") === "box-workload");
    const env = arrayAt(box, "env");
    assert.equal(env.length, 1);
    assert.equal(propertyAt(env[0], "name"), "OCE_STRANDS_OPENAI_KEY");
    assert.equal(propertyAt(env[0], "value"), undefined);
    assert.ok(textAt(env[0], "valueFrom", "secretKeyRef", "name"));
    assert.equal(invoke(dir).status, 1);
    assert.deepEqual(readPrivateOutput(file), bytes);

    const refused = join(root, "refused");
    save(routing, { enabled: false });
    assert.equal(invoke(refused).status, 1);
    save(routing, { ...routingInput, gatewayNamespace: "other-control" });
    assert.equal(invoke(refused).status, 1);
    save(routing, { ...routingInput, tenantGatewayPort: 8081 });
    assert.equal(invoke(refused).status, 1);
    save(routing, routingInput);
    assert.equal(invoke(refused, ["--secret", site]).status, 1);
    save(tenant, { ...pins, data: { value: "invented" } });
    assert.equal(invoke(refused).status, 1);
    save(tenant, { ...pins, namespaceName: "oce-incorrect" });
    assert.equal(invoke(refused).status, 1);
    save(tenant, pins);
    save(site, stockInput(bound));
    assert.equal(invoke(refused).status, 1);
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
    const tenant = {
      namespaceId: bound.namespaceId,
      namespaceName: bound.namespaceName,
      namespaceUid: bound.namespaceUid,
      policyVersion: bound.policyVersion,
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
          "prepare-stock-box-transition: refused at " + refusalStage + ".\n",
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
      const selectors: Values[] = [];
      for (const doc of manifests.split(/\n---\n/)) {
        if (!/^kind: NetworkPolicy$/m.test(doc)) {
          continue;
        }
        const policy = loadYaml(doc);
        const egress = propertyAt(policy, "spec", "egress");
        if (!Array.isArray(egress)) {
          continue;
        }
        for (const rule of egress) {
          const peers = propertyAt(rule, "to");
          if (!Array.isArray(peers)) {
            continue;
          }
          for (const peer of peers) {
            const podSelector = propertyAt(peer, "podSelector");
            if (!podSelector) {
              continue;
            }
            const match = objectAt(podSelector, "matchLabels");
            if (Object.hasOwn(match, "example.org/dns-worker")) {
              selectors.push(match);
            }
          }
        }
      }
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
    ) {
      const binding = direction === "bind";
      const count = propertyAt(values, "worker", "replicaCount");
      const prior = binding ? original.installation : commissioned.installation;
      const next = binding ? commissioned.installation : original.installation;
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
      if (binding) {
        const stopped = structuredClone(values);
        objectAt(stopped, "worker").replicaCount = typeof count === "string" ? "0" : 0;
        save("values.json", stopped);
        invoke(refused, "predecessor and transition", "bind requires one Worker");
        assert.equal(existsSync(refused), false);
      } else if (count === 0) {
        // Exercise predecessor drift on recovery while the bound Worker is still stopped.
        save("request.json", { ...request, secret: "missing.json" });
        invoke(refused, "startup Secret");
        assert.equal(existsSync(refused), false);
        // Swap the checked Secret directory for another valid private directory.
        // Both files would pass all content checks.
        for (const name of ["source", "substitute"]) {
          mkdirSync(join(root, name), { mode: 0o700 });
          save(join(name, "secret.json"), secret);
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

        const cases: Record<
          string,
          (input: { request: typeof request; secret: typeof secret; values: Values }) => void
        > = {
          "missing database Secret": ({ values }) => {
            delete objectAt(values, "database").secretName;
          },
          "missing database URL key": ({ values }) => {
            delete objectAt(values, "database").appUrlKey;
          },
          "missing auth Secret key": ({ values }) => {
            delete objectAt(values, "auth").secretKey;
          },
          "missing Gateway API key Secret": ({ values }) => {
            delete objectAt(values, "gatewayRouting", "private").apiKeySecretName;
          },
          "invalid replica spelling": ({ values }) => {
            objectAt(values, "worker").replicaCount = "01";
          },
          "padded zero": ({ values }) => {
            objectAt(values, "worker").replicaCount = "00";
          },
          "boolean count": ({ values }) => {
            objectAt(values, "worker").replicaCount = false;
          },
          "missing DNS selector": ({ values }) => {
            delete objectAt(values, "dns").podLabels;
          },
          "wrong commissioned UID": ({ request }) => {
            request.tenant.namespaceUid = "88888888-8888-4888-8888-888888888888";
          },
          "stale resource version": ({ request }) => {
            request.predecessor.resourceVersion = "520001";
          },
          "replaced Secret": ({ request }) => {
            request.predecessor.uid = "99999999-9999-4999-8999-999999999999";
          },
          "stale pinned checksum": ({ request }) => {
            request.predecessor.sha256 = "0".repeat(64);
          },
          "reused name": ({ request }) => {
            request.successorName = name;
          },
          "other mounted Secret": ({ request }) => {
            request.successorName = textAt(values, "database", "secretName");
          },
          "wrong namespace": ({ secret }) => {
            objectAt(secret, "metadata").namespace = "other-system";
          },
          "wrong owner": ({ secret }) => {
            objectAt(secret, "metadata", "annotations")["openclaw.dev/installation-id"] =
              "ins_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
          },
          "stale mount": ({ values }) => {
            objectAt(values, "installation").secretName = "stale-mount";
          },
          "missing mounted key": ({ values }) => {
            objectAt(values, "installation").key = "missing.yaml";
          },
          "stale Helm checksum": ({ values }) => {
            objectAt(values, "controlPlane").installationChecksum = "0".repeat(64);
          },
          "mounted bytes disagree with matching pins": ({ secret }) => {
            secret.data = data(prior + "\n");
          },
          "different bytes even with matching external checksums": ({
            request,
            secret,
            values,
          }) => {
            const changed = prior + "\n";
            secret.data = data(changed);
            request.predecessor.sha256 = sha(changed);
            objectAt(values, "controlPlane").installationChecksum = sha(changed);
          },
        };
        for (const [label, mutate] of Object.entries(cases)) {
          const input = structuredClone({ request, secret, values });
          mutate(input);
          save("request.json", input.request);
          save("secret.json", input.secret);
          save("values.json", input.values);
          invoke(refused, "predecessor and transition", label);
          assert.equal(existsSync(refused), false, label);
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

    // Helm also accepts --set-string worker.replicaCount=1. Recover after the
    // API stage or retire after both stages using the same bound Secret.
    const quoted = structuredClone(initial);
    objectAt(quoted, "worker").replicaCount = "1";
    const boundStages = transition("bind", "bind-quoted", quoted, startup);
    transition("unbind", "recover-quoted", boundStages.api, boundStages.successor);
    transition("unbind", "retire", boundStages.worker, boundStages.successor);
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
    const invalid: [unknown, RegExp][] = [
      [baseInput(), /stockBox is required/],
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

  test(
    "stock-box values select the chart's Worker readiness route and ReplicaSet read",
    { skip: helmSkip },
    () => {
      const output = renderCli("stock-box", stockInput(bound));
      const manifests = helmTemplate(output);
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
      const egress = arrayAt(spec, "egress");
      assert.equal(egress.length, 1);
      const ports = arrayAt(egress[0], "ports");
      assert.equal(ports.length, 1);
      assert.equal(propertyAt(ports[0], "protocol"), "TCP");
      assert.equal(propertyAt(ports[0], "port"), 18791);
      assert.equal(propertyAt(ports[0], "endPort"), undefined);
    },
  );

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
