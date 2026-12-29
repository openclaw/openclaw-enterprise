import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { createServer } from "node:http";
import { request } from "node:https";
import { promisify } from "node:util";
import { selfSigned } from "../helpers/certificates.ts";
import { createUpgradeResponseProxy } from "../helpers/channel-upgrade-response-proxy.ts";
import { commandPath, writeCommand } from "../helpers/fake-commands.ts";

const execute = promisify(execFile);

async function fixture(t: TestContext, enabled = true) {
  const directory = await mkdtemp(join(tmpdir(), "oce-channel-upgrade-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const values = {
    images: { controller: `registry.example/controller@sha256:${"a".repeat(64)}` },
    installation: { name: "retained-installation" },
    database: { upgradeMigration: "separate", cidrs: ["192.0.2.10/32"] },
    metrics: { enabled: true },
    api: { clients: [{ namespace: "operators", podLabels: { app: "operator" } }] },
    slackProxy: { enabled },
    gatewayRouting: { gatewayClassName: "existing-class", envoyNamespace: "existing-envoy" },
  };
  const installation = {
    drivers: {
      compute: {
        id: "compute-kubernetes",
        configuration: {
          images: { gateway: "unchanged-runtime", agent: "unchanged-harness" },
          runtime: {
            gatewayStorageClassName: "retained-storage",
            ...(enabled
              ? {
                  channels: {
                    proxyUrl: "http://openclaw-enterprise-slack-proxy.oce-system.svc:3128",
                    managedProxy: {
                      hostname: "openclaw-enterprise-slack-proxy.oce-system.svc",
                      namespace: "oce-system",
                      port: 3128,
                      podLabels: {
                        "app.kubernetes.io/name": "openclaw-enterprise",
                        "app.kubernetes.io/instance": "oce",
                        "app.kubernetes.io/component": "slack-proxy",
                      },
                    },
                  },
                }
              : {}),
          },
        },
      },
    },
    presets: { files: ["retained.json"] },
  };
  for (const [name, value] of Object.entries({ values, installation })) {
    await writeFile(join(directory, `${name}.yaml`), JSON.stringify(value), { mode: 0o600 });
  }
  const args = [
    "--values",
    join(directory, "values.yaml"),
    "--installation",
    join(directory, "installation.yaml"),
    "--namespace",
    "oce-system",
    "--release",
    "oce",
  ];
  const run = (action: string, extra: string[] = [], env = process.env) =>
    spawnSync("python3", ["scripts/upgrade-channel-egress", action, ...args, ...extra], {
      encoding: "utf8",
      env,
    });
  return { directory, values, installation, run };
}

test("one-off preparation patches actual files and preserves unrelated settings", async (t) => {
  const f = await fixture(t);
  // The source release still stores its private endpoint in Compute. Channel
  // migration must produce one usable pair without losing the forwarded port.
  const sourceValues = {
    ...f.values,
    gatewayRouting: {
      ...f.values.gatewayRouting,
      apiKeySecretName: "private-key",
      envoyHttpsTargetPort: 10443,
    },
  };
  await writeFile(join(f.directory, "values.yaml"), JSON.stringify(sourceValues));
  const original = structuredClone(f.installation);
  Object.assign(original.drivers.compute.configuration, {
    network: { gatewayPort: 8080 },
    gatewayRouting: {
      gatewayName: "oce-agent-gateways",
      gatewayNamespace: "oce-system",
      envoyNamespace: "existing-envoy",
      endpointPort: 14443,
    },
  });
  await writeFile(join(f.directory, "installation.yaml"), JSON.stringify(original));
  const output = join(f.directory, "prepared");
  const result = f.run("prepare", [
    "--out-dir",
    output,
    "--excluded-cidr",
    "10.42.0.0/16",
    "--excluded-cidr",
    "10.43.0.0/16",
    "--excluded-cidr",
    "192.0.2.3/32",
  ]);
  assert.equal(result.status, 0, result.stderr);
  const values = JSON.parse(await readFile(join(output, "values.yaml"), "utf8"));
  const installation = JSON.parse(await readFile(join(output, "installation.yaml"), "utf8"));
  assert.equal(values.slackProxy, undefined);
  assert.deepEqual(values.gatewayRouting.private, {
    apiKeySecretName: "private-key",
    endpointPort: 14443,
  });
  assert.equal(installation.drivers.compute.configuration.gatewayRouting, undefined);
  assert.equal(values.channelEgress.enabled, true);
  assert.equal(values.channelEgress.gatewayClassName, "existing-class");
  assert.equal(values.channelEgress.envoyNamespace, "existing-envoy");
  assert.deepEqual(values.database, f.values.database);
  assert.deepEqual(installation.presets, f.installation.presets);
  assert.deepEqual(
    installation.drivers.compute.configuration.images,
    f.installation.drivers.compute.configuration.images,
  );
  assert.equal(
    installation.drivers.compute.configuration.runtime.gatewayStorageClassName,
    "retained-storage",
  );
  assert.equal(installation.drivers.compute.configuration.runtime.channels, undefined);
  assert.deepEqual(installation.drivers.compute.configuration.runtime.channelEgress.excludedCidrs, [
    "10.42.0.0/16",
    "10.43.0.0/16",
    "192.0.2.3/32",
  ]);
  // Inputs remain the operator's original live baselines, including their old fields.
  assert.deepEqual(
    JSON.parse(await readFile(join(f.directory, "values.yaml"), "utf8")),
    sourceValues,
  );
  assert.deepEqual(
    JSON.parse(await readFile(join(f.directory, "installation.yaml"), "utf8")),
    original,
  );
  values.database.upgradeMigration = "hook";
  await writeFile(join(output, "values.yaml"), JSON.stringify(values));
  const validate = () =>
    spawnSync(
      "python3",
      [
        "scripts/upgrade-channel-egress",
        "validate",
        "--before-values",
        join(f.directory, "values.yaml"),
        "--before-installation",
        join(f.directory, "installation.yaml"),
        "--values",
        join(output, "values.yaml"),
        "--installation",
        join(output, "installation.yaml"),
        "--namespace",
        "oce-system",
        "--release",
        "oce",
      ],
      { encoding: "utf8" },
    );
  const refused = validate();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /unrelated settings/);
  values.database.upgradeMigration = f.values.database.upgradeMigration;
  values.metrics.enabled = 1;
  await writeFile(join(output, "values.yaml"), JSON.stringify(values));
  const changedType = validate();
  assert.equal(changedType.status, 1);
  assert.match(
    changedType.stderr,
    /unrelated settings/,
    "boolean and numeric values are distinct inputs",
  );
});

test("disabled legacy channels only remove obsolete fields and remain off", async (t) => {
  const f = await fixture(t, false);
  const output = join(f.directory, "prepared");
  const result = f.run("prepare", ["--out-dir", output]);
  assert.equal(result.status, 0, result.stderr);
  const values = JSON.parse(await readFile(join(output, "values.yaml"), "utf8"));
  const installation = JSON.parse(await readFile(join(output, "installation.yaml"), "utf8"));
  assert.deepEqual(values.channelEgress, { enabled: false });
  assert.deepEqual(installation, f.installation);
  // This path exits before reading the nonexistent cluster credentials.
  const dependencies = spawnSync(
    "python3",
    [
      "scripts/setup-channel-egress",
      "install",
      "--values",
      join(output, "values.yaml"),
      "--kubeconfig",
      "missing",
      "--context",
      "unused",
      "--namespace",
      "oce-system",
    ],
    { encoding: "utf8" },
  );
  assert.equal(dependencies.status, 0, dependencies.stderr);
  assert.match(dependencies.stdout, /Channels disabled/);
});

test("one-off preserves values parsed by filename and validates requested candidates", async (t) => {
  const f = await fixture(t, false);
  const input = join(f.directory, "values.properties");
  const installation = join(f.directory, "installation.yaml");
  const prepared = join(f.directory, "prepared");
  // yq reads property values as strings. The channel upgrade must preserve that type.
  await writeFile(input, "feature: true\n", { mode: 0o600 });
  const preparation = f.run("prepare", ["--values", input, "--out-dir", prepared]);
  assert.equal(preparation.status, 0, preparation.stderr);
  const candidate = await readFile(join(prepared, "values.yaml"), "utf8");
  assert.deepEqual(JSON.parse(candidate), {
    feature: "true",
    channelEgress: { enabled: false },
  });

  // The production wrapper checks copies with a .yaml.requested suffix.
  const requestedValues = join(f.directory, "candidate-values.yaml.requested");
  const requestedInstallation = join(f.directory, "candidate-installation.yaml.requested");
  await writeFile(requestedValues, candidate, { mode: 0o600 });
  await writeFile(requestedInstallation, await readFile(join(prepared, "installation.yaml")), {
    mode: 0o600,
  });
  const validation = f.run("validate", [
    "--before-values",
    input,
    "--before-installation",
    installation,
    "--values",
    requestedValues,
    "--installation",
    requestedInstallation,
  ]);
  assert.equal(validation.status, 0, validation.stderr);
  assert.equal(validation.stdout, "false\n");

  // A .properties filename must not hide a Helm display header from either command.
  for (const heading of ["USER-SUPPLIED VALUES", "COMPUTED VALUES"]) {
    await t.test(heading, async () => {
      const display = join(f.directory, "display.properties");
      const refused = join(f.directory, `${heading}-properties-refused`);
      await writeFile(display, `${heading}: \nfeature: true\n`, { mode: 0o600 });
      const preparation = f.run("prepare", ["--values", display, "--out-dir", refused]);
      const validation = f.run("validate", [
        "--before-values",
        display,
        "--before-installation",
        installation,
        "--values",
        requestedValues,
        "--installation",
        requestedInstallation,
      ]);
      for (const result of [preparation, validation]) {
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, new RegExp(`${heading} display header`));
        assert.match(result.stderr, /helm get values RELEASE --output yaml/);
      }
      await assert.rejects(access(refused), { code: "ENOENT" });
    });
  }
});

test("one-off preparation never uses a values file swapped in after inspection", async (t) => {
  const f = await fixture(t, false);
  const input = join(f.directory, "values.yaml");
  const replacement = join(f.directory, "replacement.yaml");
  const output = join(f.directory, "prepared");
  const tools = join(f.directory, "bin");
  const replacementValues = JSON.stringify({ ...f.values, metrics: { enabled: false } });
  await writeFile(replacement, replacementValues, { mode: 0o600 });
  await mkdir(tools);
  // Replace the path at the first parser invocation, then run the real yq.
  await writeFile(
    join(tools, "yq"),
    `#!/bin/sh
export PATH="$TEST_YQ_PATH"
if [ -f "$TEST_YQ_REPLACEMENT" ]; then
  mv "$TEST_YQ_REPLACEMENT" "$TEST_YQ_INPUT" || exit 1
fi
exec yq "$@"
`,
    { mode: 0o700 },
  );
  const result = f.run("prepare", ["--out-dir", output], {
    ...process.env,
    PATH: [tools, process.env.PATH].join(delimiter),
    TEST_YQ_PATH: process.env.PATH,
    TEST_YQ_INPUT: input,
    TEST_YQ_REPLACEMENT: replacement,
  });
  assert.equal(await readFile(input, "utf8"), replacementValues);
  assert.equal(result.status, 0, result.stderr);

  const values = JSON.parse(await readFile(join(output, "values.yaml"), "utf8"));
  assert.deepEqual(values.metrics, f.values.metrics);
});

test("one-off requires machine-readable Helm values captures", async (t) => {
  const f = await fixture(t, false);
  const input = join(f.directory, "values.yaml");
  const installation = join(f.directory, "installation.yaml");
  const prepared = join(f.directory, "prepared");
  const baseline = "slackProxy:\n  enabled: false\n";
  await writeFile(input, baseline);
  const preparation = f.run("prepare", ["--out-dir", prepared]);
  assert.equal(preparation.status, 0, preparation.stderr);
  const candidate = join(prepared, "values.yaml");
  const validate = (before: string, after: string) =>
    f.run("validate", [
      "--before-values",
      before,
      "--before-installation",
      installation,
      "--values",
      after,
      "--installation",
      join(prepared, "installation.yaml"),
    ]);

  for (const heading of ["USER-SUPPLIED VALUES", "COMPUTED VALUES"]) {
    await t.test(heading, async () => {
      const display = join(f.directory, "display.yaml");
      const refused = join(f.directory, "refused");
      const recapture = /helm get values RELEASE --output yaml/;
      // Helm can display a payload with a key that repeats the display heading.
      // The header must still be rejected on either side of validation.
      for (const payload of [baseline, `${heading}: keep\n${baseline}`]) {
        await writeFile(display, `${heading}: \n${payload}`, { mode: 0o600 });
        for (const result of [
          f.run("prepare", ["--values", display, "--out-dir", refused]),
          validate(display, candidate),
          validate(input, display),
        ]) {
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, new RegExp(`${heading} display header`));
          assert.match(result.stderr, recapture);
          assert.equal(result.stdout, "");
        }
        await assert.rejects(access(refused), { code: "ENOENT" });
      }

      // Helm prints a flow mapping after the header when there are no values.
      await writeFile(display, `${heading}: \n{}\n`);
      const empty = f.run("prepare", ["--values", display, "--out-dir", refused]);
      assert.equal(empty.status, 1, empty.stderr);
      assert.match(empty.stderr, /yq failed; inspect the selected resource/);
      assert.match(empty.stderr, recapture);
      await assert.rejects(access(refused), { code: "ENOENT" });

      for (const [label, entry, expected] of [
        ["mapping", `${heading}:\n  note: keep`, { note: "keep" }],
        ["explicit-null", `${heading}: null`, null],
        ["indented-null", `${heading}:\n  null`, null],
        ["quoted-key", `"${heading}":`, null],
        ["preceding-comment", `# operator note\n${heading}:`, null],
      ] as const) {
        const output = join(f.directory, `${heading}-${label}`);
        await writeFile(input, `${entry}\n${baseline}`);
        const result = f.run("prepare", ["--out-dir", output]);
        assert.equal(result.status, 0, result.stderr);
        const saved = JSON.parse(await readFile(join(output, "values.yaml"), "utf8"));
        assert.equal(Object.hasOwn(saved, heading), true);
        assert.deepEqual(saved[heading], expected);
      }
      await writeFile(input, baseline);
    });
  }
  const validated = validate(input, candidate);
  assert.equal(validated.status, 0, validated.stderr);
  assert.equal(validated.stdout, "false\n");
});

test("an ingress owner can admit the exact probe fleet before the dependency check", async (t) => {
  const f = await fixture(t);
  const output = join(f.directory, "prepared");
  const prepared = f.run("prepare", [
    "--out-dir",
    output,
    "--excluded-cidr",
    "10.42.0.0/16",
    "--excluded-cidr",
    "10.43.0.0/16",
    "--excluded-cidr",
    "192.0.2.3/32",
  ]);
  assert.equal(prepared.status, 0, prepared.stderr);
  const log = join(f.directory, "kubectl.jsonl");
  const state = join(f.directory, "kubectl-state.json");
  const probe = "oce-channel-probe-2918ac095bc0";
  await writeCommand(
    f.directory,
    "kubectl",
    `import json, os, sys
from pathlib import Path
args = sys.argv[6:]
namespace = None
if args[0] == "-n":
    namespace = args[1]
    args = args[2:]
request = None
if args[:2] == ["create", "-f"]:
    request = json.load(sys.stdin)
elif args[:2] == ["delete", "--raw"]:
    request = json.loads(Path(args[-1]).read_text())
with open(os.environ["TEST_KUBE_CALLS"], "a") as log:
    print(json.dumps([args, request, namespace]), file=log)
state_path = Path(os.environ["TEST_KUBE_STATE"])
state = json.loads(state_path.read_text())
fault = os.environ["TEST_KUBE_FAULT"]
kind = request["kind"] if request and args[0] == "create" else None
if kind == "Namespace":
    metadata = request["metadata"]
    if fault == "foreign-namespace":
        state["namespace"] = {"metadata": {"name": metadata["name"], "uid": "foreign-uid"}}
        state_path.write_text(json.dumps(state))
        sys.exit(1)
    response = {"metadata": {**metadata, "uid": "probe-namespace-uid"}}
    state["namespace"] = response
    state_path.write_text(json.dumps(state))
    if fault == "namespace-create":
        sys.exit(1)
elif kind == "NetworkPolicy":
    response = {"metadata": {**request["metadata"], "uid": "probe-egress-uid"}}
    if fault == "foreign-policy":
        state["networkpolicy"] = {"metadata": {"name": request["metadata"]["name"],
                                                "namespace": request["metadata"]["namespace"], "uid": "foreign-uid",
                                                "annotations": {"openclaw.dev/channel-probe-attempt": state["namespace"]["metadata"]["annotations"]["openclaw.dev/channel-probe-attempt"]}}}
        state_path.write_text(json.dumps(state))
        sys.exit(1)
    state["networkpolicy"] = response
    state_path.write_text(json.dumps(state))
    if fault == "policy-create":
        sys.exit(1)
elif args[0] == "get" and args[1] in state and args[2] == os.environ["TEST_PROBE_NAME"]:
    response = state[args[1]]
elif args[:2] == ["get", "deployment"]:
    response = {"spec": {"template": {"spec": {"containers": [{"image": "envoyproxy/gateway:v1.6.7"}]}}}}
elif args[:2] == ["get", "configmap"]:
    response = {"data": {"envoy-gateway.yaml": '{"extensionApis":{"enableEnvoyPatchPolicy":true}}'}}
elif args[:2] == ["get", "gatewayclass"]:
    response = {"spec": {"controllerName": "gateway.envoyproxy.io/gatewayclass-controller"}}
elif args[:2] == ["get", "pods"]:
    # Stop before port-forward. This test checks fleet identity and resource ownership.
    response = {"items": []}
else:
    response = {}
print(json.dumps(response))
`,
    { interpreter: "python3" },
  );
  const env = {
    ...process.env,
    PATH: commandPath(f.directory),
    TEST_KUBE_CALLS: log,
    TEST_KUBE_STATE: state,
    TEST_PROBE_NAME: probe,
  };
  const run = async (name: string, fault = "none") => {
    await writeFile(state, "{}");
    await writeFile(log, "");
    return spawnSync(
      "python3",
      [
        "scripts/setup-channel-egress",
        "check",
        "--values",
        join(output, "values.yaml"),
        "--kubeconfig",
        "unused",
        "--context",
        "fixture",
        "--namespace",
        "oce-system",
        "--probe-name",
        name,
      ],
      { encoding: "utf8", env: { ...env, TEST_KUBE_FAULT: fault } },
    );
  };
  const calls = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const failed = await run(probe);
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /probe expected exactly one owned Envoy Pod/u);
  const recorded = await calls();
  const creates = recorded.filter(([args]) => args[0] === "create");
  assert.equal(creates.length, 3);
  assert.equal(creates[0][1].kind, "Namespace");
  assert.equal(creates[0][1].metadata.name, probe);
  const attemptAnnotation = "openclaw.dev/channel-probe-attempt";
  assert.match(creates[0][1].metadata.annotations[attemptAnnotation], /^[a-f0-9]{32}$/u);
  assert.equal(creates[1][1].kind, "NetworkPolicy");
  assert.equal(creates[1][1].metadata.name, probe);
  assert.equal(creates[1][1].metadata.namespace, "existing-envoy");
  assert.match(creates[1][1].metadata.annotations[attemptAnnotation], /^[a-f0-9]{32}$/u);
  assert.notEqual(
    creates[0][1].metadata.annotations[attemptAnnotation],
    creates[1][1].metadata.annotations[attemptAnnotation],
  );
  assert.deepEqual(creates[1][1].spec.podSelector.matchLabels, {
    "gateway.envoyproxy.io/owning-gateway-name": probe,
    "gateway.envoyproxy.io/owning-gateway-namespace": probe,
  });
  assert.deepEqual(creates[1][1].spec.egress[0], {
    to: [{ podSelector: { matchLabels: { "control-plane": "envoy-gateway" } } }],
    ports: [{ protocol: "TCP", port: 18000 }],
  });
  const gateway = creates[2][1].items.find((item: { kind: string }) => item.kind === "Gateway");
  assert.deepEqual(gateway.metadata, { name: probe, namespace: probe });
  assert.deepEqual(
    recorded.filter(([args]) => args[0] === "delete").map(([, data]) => data.preconditions.uid),
    ["probe-namespace-uid", "probe-egress-uid"],
  );
  const teardown = (records: Awaited<ReturnType<typeof calls>>) =>
    records
      .filter(([args]) => args[0] === "delete" || args.includes("--for=delete"))
      .map(([args, data, namespace]) =>
        args[0] === "delete" ? [args[0], data.preconditions.uid] : [args[1], namespace],
      );
  const settledProbe = [
    ["delete", "probe-namespace-uid"],
    ["namespace", null],
    ["pods", "existing-envoy"],
    ["delete", "probe-egress-uid"],
    ["networkpolicy", "existing-envoy"],
  ];
  assert.deepEqual(teardown(recorded), settledProbe);

  const invalid = await run("kube-system");
  assert.equal(invalid.status, 2, invalid.stderr);
  assert.match(invalid.stderr, /oce-channel-probe- followed by 12 lowercase hexadecimal digits/u);
  assert.equal(await readFile(log, "utf8"), "");

  const collision = await run(probe, "foreign-namespace");
  assert.equal(collision.status, 1, collision.stderr);
  assert.match(collision.stderr, /Unsettled Namespace create/);
  // A failed namespace create grants no authority over the resources of its current owner.
  assert.deepEqual(
    (await calls())
      .filter(([args]) => args[0] === "create" || args[0] === "delete")
      .map(([args, data]) => [args[0], data.kind]),
    [["create", "Namespace"]],
  );
  // The server may have committed either create before the client reported failure.
  for (const [fault, kind, namespace, uids] of [
    ["namespace-create", "namespace", null, ["probe-namespace-uid"]],
    [
      "policy-create",
      "networkpolicy",
      "existing-envoy",
      ["probe-namespace-uid", "probe-egress-uid"],
    ],
  ] as const) {
    const interrupted = await run(probe, fault);
    assert.equal(interrupted.status, 1, interrupted.stderr);
    assert.match(interrupted.stderr, /kubectl failed/u);
    const attempts = await calls();
    assert.ok(
      attempts.some(
        ([args, , observedNamespace]) =>
          args[0] === "get" &&
          args[1] === kind &&
          args[2] === probe &&
          observedNamespace === namespace,
      ),
      fault,
    );
    assert.deepEqual(
      attempts.filter(([args]) => args[0] === "delete").map(([, data]) => data.preconditions.uid),
      uids,
      fault,
    );
    assert.equal(attempts.filter(([args]) => args[0] === "create").length, uids.length, fault);
    assert.deepEqual(
      teardown(attempts),
      kind === "networkpolicy" ? settledProbe : settledProbe.slice(0, 3),
      fault,
    );
  }
  const foreignPolicy = await run(probe, "foreign-policy");
  assert.equal(foreignPolicy.status, 1, foreignPolicy.stderr);
  assert.match(foreignPolicy.stderr, /Unsettled NetworkPolicy create/);
  assert.deepEqual(
    (await calls())
      .filter(([args]) => args[0] === "delete")
      .map(([, data]) => data.preconditions.uid),
    ["probe-namespace-uid"],
    "the Namespace marker must not establish policy ownership",
  );
});

test("one-off preparation refuses wrong release, external proxy, and unprotected input", async (t) => {
  const f = await fixture(t);
  const output = join(f.directory, "prepared");
  const wrongRelease = f.run("prepare", ["--release", "another-release", "--out-dir", output]);
  assert.equal(wrongRelease.status, 1);
  assert.match(wrongRelease.stderr, /matching runtime settings/);
  f.installation.drivers.compute.configuration.runtime.channels!.proxyUrl = "http://192.0.2.1:3128";
  await writeFile(join(f.directory, "installation.yaml"), JSON.stringify(f.installation));
  const external = f.run("prepare", ["--out-dir", output]);
  assert.equal(external.status, 1);
  assert.match(external.stderr, /matching runtime settings/);
  await chmod(join(f.directory, "values.yaml"), 0o644);
  const publicInput = f.run("prepare", ["--out-dir", output]);
  assert.equal(publicInput.status, 1);
  assert.match(publicInput.stderr, /private regular files/);
});

test("one-off checks original Harness overrides before stopping any Agent", async (t) => {
  const build = await mkdtemp(join(tmpdir(), "oce-channel-cli-"));
  t.after(() => rm(build, { recursive: true, force: true }));
  const occ = join(build, "occ");
  await execute("go", ["build", "-trimpath", "-o", occ, "./cmd/occ"]);
  const writeJson = (path: string, value: unknown) =>
    writeFile(path, JSON.stringify(value), { mode: 0o600 });
  const keyFile = join(build, "service-key.json");
  await writeJson(keyFile, { data: { key: "fixture-key" } });
  const overrides = {
    modelProvider: { protocol: "openai-responses", baseUrl: "https://models.example.com/v1" },
  };
  const id = (prefix: string, digit: number) =>
    `${prefix}_00000000-0000-4000-8000-00000000000${digit}`;
  const namespaceId = id("ns", 1);
  const installationId = id("ins", 2);
  const envBinding = (kind: "secret" | "credential_source", id: string) => ({
    source: { kind, namespaceId, id },
    delivery: { type: "env" },
  });

  async function lifecycleFixture(
    t: TestContext,
    unavailable?: { index: number; kind: "missing-overrides" | "missing-revision" },
    recordedStops?: readonly ["complete" | "unsent", "unsent" | "sending"],
  ) {
    let missing = unavailable;
    const directory = await mkdtemp(join(build, "operations-"));
    const inventory = join(directory, "inventory");
    const target = (index: 0 | 1) => {
      const agentId = id("agt", 3 + index);
      const originalRevisionId = id("rev", 5 + index);
      const deploymentId = id("rev", 7 + index);
      const configurationId = id("cfg", 3 + index);
      const base = `/namespaces/${namespaceId}/agents/${agentId}`;
      const configurationPath = `/namespaces/${namespaceId}/configurations/${configurationId}`;
      return {
        index,
        agentId,
        originalRevisionId,
        deploymentId,
        base,
        agent: {
          id: agentId,
          namespaceId,
          status: "active",
          desiredRuntimeState: "running",
          activeRevisionId: originalRevisionId,
          configurationId,
        },
        configuration: {
          id: configurationId,
          namespaceId,
          kind: "agent",
          generation: 1,
          values: {} as Record<string, unknown>,
          secretBindings: {
            MODEL_KEY: {
              source: { kind: "secret", namespaceId, id: id("sec", 3 + index) },
              delivery: { type: "env" },
            },
          } as Record<string, unknown>,
        },
        configurationRead: `GET ${configurationPath}`,
        revisionRead: `GET ${base}/revisions/${originalRevisionId}`,
        stopWrite: `POST ${base}/stop?expectedActiveRevisionId=${originalRevisionId}`,
        deployWrite: `POST ${base}/deploy`,
      };
    };
    const targets = [target(0), target(1)] as const;
    const previouslyStopped = {
      ...targets[0].agent,
      id: id("agt", 9),
      desiredRuntimeState: "stopped",
      activeRevisionId: null,
    };
    const agents = [...targets.map(({ agent }) => agent), previouslyStopped].map((agent) => ({
      ...agent,
      executionMode: "dedicated",
      deploymentInProgress: false,
    }));
    await mkdir(inventory);
    await writeJson(join(inventory, "restart-preflight.json"), {
      installationId,
      namespaces: [{ id: namespaceId, status: "ready", agents }],
    });
    const journal = join(directory, "channel-agent-operations.json");
    if (recordedStops) {
      const operations = targets.map(({ agentId, originalRevisionId, agent, index }) => {
        const stop = recordedStops[index];
        if (stop === "complete") {
          agent.desiredRuntimeState = "stopped";
          agent.activeRevisionId = "";
        }
        return { namespaceId, agentId, originalRevisionId, stop, deploy: "unsent" };
      });
      await writeJson(journal, { installationId, targets: operations });
    }

    const requests: string[] = [];
    const deployBodies: string[] = [];
    // The real CLI resolves and serializes overrides; this loopback server only
    // supplies revision/lifecycle responses and records the resulting wire effects.
    const server = createServer((incoming, outgoing) => {
      const wire = `${incoming.method} ${incoming.url}`;
      requests.push(wire);
      const send = (data: unknown, status = 200) =>
        outgoing
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify({ data, meta: { requestId: "fixture" } }));
      const configuration = targets.find((target) => wire === target.configurationRead);
      if (configuration) {
        return send(configuration.configuration);
      }
      const selected = targets.find(({ base }) => incoming.url?.startsWith(base));
      if (!selected) {
        return outgoing.writeHead(404).end();
      }
      const { agent, agentId, base, deploymentId, index, originalRevisionId } = selected;
      switch (wire) {
        case `GET ${base}`:
          return send(agent);
        case selected.stopWrite:
          agent.desiredRuntimeState = "stopped";
          agent.activeRevisionId = "";
          return send({ ...agent, activeRevisionId: originalRevisionId }, 202);
        case selected.revisionRead:
          if (missing?.index === index && missing.kind === "missing-revision") {
            return outgoing.writeHead(404).end();
          }
          return send({
            id: originalRevisionId,
            namespaceId,
            agentId,
            revision: 1,
            harness: {
              id: "codex",
              version: "fixture",
              mode: "dedicated",
              overrides: missing?.index === index ? undefined : index === 0 ? overrides : {},
            },
          });
        case selected.deployWrite: {
          let body = "";
          incoming.setEncoding("utf8");
          incoming.on("data", (chunk: string) => (body += chunk));
          incoming.on("end", () => {
            deployBodies.push(body);
            agent.desiredRuntimeState = "running";
            agent.activeRevisionId = deploymentId;
            send({ id: deploymentId, namespaceId, agentId, revision: 2 }, 202);
          });
          return;
        }
        case `GET ${base}/deployments/${deploymentId}`:
          return send({ deploymentId, namespaceId, agentId, status: "succeeded" });
        default:
          return outgoing.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const env = {
      PATH: process.env.PATH,
      OCC_URL: `http://127.0.0.1:${address.port}`,
      OCC_SERVICE_KEY_FILE: keyFile,
    };
    const run = (action: "stop" | "deploy", binary = occ) => {
      const args = [
        "scripts/upgrade-channel-egress",
        action,
        "--evidence-dir",
        directory,
        "--occ",
        binary,
        "--timeout-seconds",
        "5",
      ];
      return execute("python3", args, { env, timeout: 15_000 });
    };
    const setUnavailable = (value: typeof unavailable) => {
      missing = value;
    };
    return { requests, deployBodies, journal, run, setUnavailable, targets };
  }

  await t.test(
    "all exact reads precede Stop and Deploy re-reads the original revision",
    async (t) => {
      const f = await lifecycleFixture(t);
      const [first, second] = f.targets;
      // Retired selections in a dormant account do not affect the upgrade.
      // Active Slack sender and channel selections use literal IDs.
      first.configuration.values.channels = {
        slack: {
          enabled: true,
          appToken: "${SLACK_APP}",
          botToken: { source: "env", id: "SLACK_BOT" },
          replyToMode: "${SLACK_REPLY_MODE}",
          allowFrom: ["U0123ABCDEF"],
          channels: { C0123ABCDEF: { users: ["U0123ABCDEF"] } },
          accounts: {
            paused: {
              enabled: false,
              signingSecret: "${PAUSED_SLACK_SIGNING}",
              allowFrom: ["${PAUSED_SLACK_SENDERS}"],
            },
          },
        },
      };
      Object.assign(first.configuration.secretBindings, {
        SLACK_APP: envBinding("credential_source", id("cs", 5)),
        SLACK_BOT: envBinding("credential_source", id("cs", 6)),
        SLACK_REPLY_MODE: envBinding("secret", id("sec", 8)),
        PAUSED_SLACK_SIGNING: envBinding("secret", id("sec", 9)),
        PAUSED_SLACK_SENDERS: envBinding("secret", id("sec", 1)),
      });
      await f.run("stop");
      await f.run("deploy");
      assert.deepEqual(
        f.requests.filter((wire) => wire.startsWith("POST") || wire.includes("/revisions/")),
        [
          first.revisionRead,
          second.revisionRead,
          first.stopWrite,
          second.stopWrite,
          first.revisionRead,
          first.revisionRead,
          first.deployWrite,
          second.revisionRead,
          second.revisionRead,
          second.deployWrite,
        ],
      );
      assert.deepEqual(
        f.deployBodies.map((body) => (body === "" ? undefined : JSON.parse(body))),
        [{ harnessOverrides: overrides }, undefined],
      );
    },
  );

  await t.test("a later legacy Slack binding refuses before any Agent Stop", async (t) => {
    const f = await lifecycleFixture(t);
    const [, later] = f.targets;
    // Stop leaves the old binding in the admitted revision. The operator must
    // retire it before attempting the upgrade.
    later.configuration.values = {
      channels: { slack: { enabled: true, botToken: { source: "env", id: "SLACK_BOT" } } },
    };
    later.configuration.secretBindings.SLACK_BOT = envBinding("secret", id("sec", 8));
    await assert.rejects(
      f.run("stop"),
      /public Namespace Secret.*Stop alone leaves saved revisions.*Credential Sources/,
    );
    assert.equal(
      f.requests.some((wire) => wire.startsWith("POST")),
      false,
    );
    assert.ok(f.requests.includes(later.configurationRead));
    const journal = JSON.parse(await readFile(f.journal, "utf8"));
    assert.ok(journal.targets.every((target: { stop: string }) => target.stop === "unsent"));
  });

  await t.test("a later Slack policy reference refuses before any Agent Stop", async (t) => {
    const f = await lifecycleFixture(t);
    const [, later] = f.targets;
    // Tokens have already moved to Sources. The old controller still accepts a
    // public Secret binding for a policy selection that the destination will refuse.
    later.configuration.values = {
      channels: {
        slack: {
          enabled: true,
          appToken: "${SLACK_APP}",
          botToken: { source: "env", id: "SLACK_BOT" },
          accounts: { support: { enabled: true, allowFrom: ["${SUPPORT_SENDERS}"] } },
        },
      },
    };
    Object.assign(later.configuration.secretBindings, {
      SLACK_APP: envBinding("credential_source", id("cs", 5)),
      SLACK_BOT: envBinding("credential_source", id("cs", 6)),
      SUPPORT_SENDERS: envBinding("secret", id("sec", 8)),
    });
    await assert.rejects(
      f.run("stop"),
      /channels\.slack\.accounts\.support\.allowFrom\[0\].*literal Slack user IDs/,
    );
    assert.ok(f.requests.includes(later.configurationRead));
    assert.ok(f.requests.every((wire) => wire.startsWith("GET ") && !wire.includes("/secrets")));
    const journal = JSON.parse(await readFile(f.journal, "utf8"));
    assert.ok(journal.targets.every((target: { stop: string }) => target.stop === "unsent"));
  });

  for (const kind of ["missing-overrides", "missing-revision"] as const) {
    await t.test(`a later Agent with ${kind} prevents every Stop and Deploy request`, async (t) => {
      const f = await lifecycleFixture(t, { index: 1, kind });
      await assert.rejects(f.run("stop"), /Harness override retention/);
      assert.deepEqual(
        f.requests,
        f.targets.map(({ revisionRead }) => revisionRead),
      );
      const journal = JSON.parse(await readFile(f.journal, "utf8"));
      assert.deepEqual(
        journal.targets.map(({ stop, deploy }: { stop: string; deploy: string }) => [stop, deploy]),
        [
          ["unsent", "unsent"],
          ["unsent", "unsent"],
        ],
      );
    });
  }

  await t.test("a failed revision read before Deploy leaves that Deploy unsent", async (t) => {
    const f = await lifecycleFixture(t);
    const [first, second] = f.targets;
    await f.run("stop");
    f.setUnavailable({ index: 1, kind: "missing-revision" });
    f.requests.length = 0;
    await assert.rejects(f.run("deploy"), /Harness override retention/);
    assert.deepEqual(
      f.requests.filter((wire) => wire.startsWith("POST") || wire.includes("/revisions/")),
      [first.revisionRead, first.revisionRead, first.deployWrite, second.revisionRead],
    );
    const journal = JSON.parse(await readFile(f.journal, "utf8"));
    assert.deepEqual(
      journal.targets.map(({ stop, deploy }: { stop: string; deploy: string }) => [stop, deploy]),
      [
        ["complete", "complete"],
        ["complete", "unsent"],
      ],
    );
    // Once the original revision is readable again, the same run resumes.
    f.setUnavailable(undefined);
    f.requests.length = 0;
    await f.run("deploy");
    assert.deepEqual(
      f.requests.filter((wire) => wire.startsWith("POST") || wire.includes("/revisions/")),
      [second.revisionRead, second.revisionRead, second.deployWrite],
    );
  });

  await t.test("resume checks an already completed Stop before sending another", async (t) => {
    const f = await lifecycleFixture(t, { index: 0, kind: "missing-revision" }, [
      "complete",
      "unsent",
    ]);
    const original = await readFile(f.journal, "utf8");
    await assert.rejects(f.run("stop"), /Harness override retention/);
    assert.deepEqual(f.requests, [f.targets[0].revisionRead]);
    assert.equal(await readFile(f.journal, "utf8"), original);
  });

  await t.test(
    "a later uncertain Stop blocks new requests and preserves its receipt",
    async (t) => {
      const f = await lifecycleFixture(t, undefined, ["unsent", "sending"]);
      const original = await readFile(f.journal, "utf8");
      await assert.rejects(f.run("stop"), /stop outcome is unknown/);
      assert.deepEqual(f.requests, []);
      assert.equal(await readFile(f.journal, "utf8"), original);
    },
  );

  await t.test("an unsupported OCC binary refuses before any Stop", async (t) => {
    const f = await lifecycleFixture(t);
    const unsupported = join(build, "occ-unsupported");
    // Let Cobra reject an unknown option while preserving working lifecycle
    // commands, as with an OCC binary predating the check.
    await writeFile(
      unsupported,
      `#!/usr/bin/env python3
import os, sys
from pathlib import Path
occ = Path(__file__).with_name("occ")
os.execv(occ, [str(occ), *["--unknown-option" if arg == "--check-retain-harness-overrides" else arg for arg in sys.argv[1:]]])
`,
      { mode: 0o700 },
    );
    await assert.rejects(f.run("stop", unsupported), /Harness override retention/);
    assert.deepEqual(f.requests, []);
  });
});

test("one-off refuses an uncertain deployment before invoking any OCC command", async (t) => {
  const f = await fixture(t);
  const inventory = join(f.directory, "inventory");
  await mkdir(inventory);
  const namespaceId = "ns_00000000-0000-4000-8000-000000000001";
  const agentId = "agt_00000000-0000-4000-8000-000000000002";
  const originalRevisionId = "rev_00000000-0000-4000-8000-000000000003";
  const installationId = "ins_00000000-0000-4000-8000-000000000004";
  await writeFile(
    join(inventory, "restart-preflight.json"),
    JSON.stringify({
      installationId,
      namespaces: [
        {
          id: namespaceId,
          status: "ready",
          agents: [
            {
              id: agentId,
              status: "active",
              desiredRuntimeState: "running",
              executionMode: "dedicated",
              activeRevisionId: originalRevisionId,
              deploymentInProgress: false,
              repositoryWorkerRestart: "not-applicable",
            },
          ],
        },
      ],
    }),
    { mode: 0o600 },
  );
  const journal = join(f.directory, "channel-agent-operations.json");
  const receipt = JSON.stringify({
    installationId,
    targets: [{ namespaceId, agentId, originalRevisionId, stop: "complete", deploy: "sending" }],
  });
  await writeFile(journal, receipt, { mode: 0o600 });
  const result = spawnSync(
    "python3",
    [
      "scripts/upgrade-channel-egress",
      "deploy",
      "--evidence-dir",
      f.directory,
      "--occ",
      "/missing-occ-must-not-be-invoked",
      "--timeout-seconds",
      "1",
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outcome is unknown/);
  assert.match(result.stderr, /Do not resubmit automatically/);
  assert.equal(
    await readFile(journal, "utf8"),
    receipt,
    "refusal must retain the uncertain receipt",
  );
});

test("quiesced one-off recovery verifies recorded Stops without contacting the stopped API", async (t) => {
  const f = await fixture(t);
  const inventory = join(f.directory, "inventory");
  await mkdir(inventory);
  const namespaceId = "ns_00000000-0000-4000-8000-000000000001";
  const agentId = "agt_00000000-0000-4000-8000-000000000002";
  const originalRevisionId = "rev_00000000-0000-4000-8000-000000000003";
  const installationId = "ins_00000000-0000-4000-8000-000000000004";
  const before = {
    installationId,
    namespaces: [
      {
        id: namespaceId,
        status: "ready",
        agents: [
          {
            id: agentId,
            status: "active",
            desiredRuntimeState: "running",
            executionMode: "dedicated",
            activeRevisionId: originalRevisionId as string | null,
            deploymentInProgress: false,
            repositoryWorkerRestart: "not-applicable" as string | null,
          },
        ],
      },
    ],
  };
  const stopped = structuredClone(before);
  Object.assign(stopped.namespaces[0]!.agents[0]!, {
    desiredRuntimeState: "stopped",
    activeRevisionId: null,
    repositoryWorkerRestart: null,
  });
  await writeFile(join(inventory, "restart-preflight.json"), JSON.stringify(before), {
    mode: 0o600,
  });
  await writeFile(join(inventory, "before-stop-selection.json"), JSON.stringify(stopped), {
    mode: 0o600,
  });
  const journal = join(f.directory, "channel-agent-operations.json");
  const receipt = {
    installationId,
    targets: [{ namespaceId, agentId, originalRevisionId, stop: "complete", deploy: "unsent" }],
  };
  await writeFile(journal, JSON.stringify(receipt), { mode: 0o600 });
  const run = () =>
    spawnSync(
      "python3",
      [
        "scripts/upgrade-channel-egress",
        "verify-stopped",
        "--evidence-dir",
        f.directory,
        "--occ",
        "/stopped-api-must-not-be-contacted",
        "--timeout-seconds",
        "1",
      ],
      { encoding: "utf8" },
    );
  const verified = run();
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /pre-quiescence inventory are confirmed/);
  // An accepted Stop is not evidence of completed cleanup, even while writers are off.
  receipt.targets[0]!.stop = "accepted";
  await writeFile(journal, JSON.stringify(receipt));
  const incomplete = run();
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /every original Stop to be complete/);
});

test("upgrade response proxy only forwards paths to its selected upstream", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-upgrade-proxy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tls = await selfSigned(directory);
  const paths: string[] = [];
  const upstream = createServer((incoming, outgoing) => {
    paths.push(incoming.url!);
    outgoing.writeHead(200).end("fixture");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const proxy = await createUpgradeResponseProxy({
    upstream: `http://127.0.0.1:${address.port}`,
    key: tls.key,
    cert: tls.cert,
  });
  t.after(() => proxy.close());
  const status = (path: string) =>
    new Promise<number>((resolve, reject) => {
      const call = request(proxy.url, { path, ca: tls.cert }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode!));
      });
      call.on("error", reject);
      call.end();
    });
  assert.equal(await status("/installation?probe=true"), 200);
  // A client cannot select another service even when it is reachable locally.
  assert.equal(await status(`http://127.0.0.1:${address.port}/absolute`), 400);
  assert.equal(await status(`//127.0.0.1:${address.port}/relative`), 400);
  assert.deepEqual(paths, ["/installation?probe=true"]);
});

test("setup-channel-egress honors timeout-seconds and reports missing executables and timeouts without leaking secrets", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-setup-channel-egress-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const emptyBin = join(directory, "empty-bin");
  const yqOnlyBin = join(directory, "yq-only-bin");
  await mkdir(emptyBin);
  await mkdir(yqOnlyBin);
  const valuesFile = join(directory, "secret-values-token.yaml");
  await writeFile(
    valuesFile,
    JSON.stringify({
      channelEgress: {
        enabled: true,
        excludedCidrs: ["10.42.0.0/16"],
      },
    }),
    { mode: 0o600 },
  );
  const secretKubeconfig = join(directory, "secret-kubeconfig-token");
  const secretContext = "secret-context-token";
  const baseArgs = [
    "scripts/setup-channel-egress",
    "check",
    "--values",
    valuesFile,
    "--kubeconfig",
    secretKubeconfig,
    "--context",
    secretContext,
    "--namespace",
    "oce-system",
  ];

  const realPython3 = spawnSync("which", ["python3"], { encoding: "utf8" });
  assert.equal(realPython3.status, 0, realPython3.stderr);
  const python3 = realPython3.stdout.trim();

  const missingYq = spawnSync(python3, baseArgs, {
    encoding: "utf8",
    env: { PATH: emptyBin },
  });
  assert.equal(missingYq.status, 1, missingYq.error?.message ?? missingYq.stderr);
  assert.equal(missingYq.stderr.trim(), "setup-channel-egress: yq is required on PATH");
  assert.doesNotMatch(missingYq.stderr, /secret-/);

  const realYq = spawnSync("which", ["yq"], { encoding: "utf8" });
  assert.equal(realYq.status, 0, realYq.stderr);
  await writeFile(
    join(yqOnlyBin, "yq"),
    `#!/bin/sh\nexec ${JSON.stringify(realYq.stdout.trim())} "$@"\n`,
    { mode: 0o700 },
  );
  const missingKubectl = spawnSync(python3, baseArgs, {
    encoding: "utf8",
    env: { PATH: yqOnlyBin },
  });
  assert.equal(missingKubectl.status, 1, missingKubectl.error?.message ?? missingKubectl.stderr);
  assert.equal(missingKubectl.stderr.trim(), "setup-channel-egress: kubectl is required on PATH");
  assert.doesNotMatch(missingKubectl.stderr, /secret-/);

  const invalidTimeout = spawnSync(python3, [...baseArgs, "--timeout-seconds", "0"], {
    encoding: "utf8",
  });
  assert.equal(invalidTimeout.status, 1, invalidTimeout.error?.message ?? invalidTimeout.stderr);
  assert.equal(
    invalidTimeout.stderr.trim(),
    "setup-channel-egress: --timeout-seconds must be positive",
  );

  const unitCheck = spawnSync(
    "python3",
    [
      "-c",
      `import errno, importlib.machinery, importlib.util, json, re, subprocess, sys
from unittest import mock

loader = importlib.machinery.SourceFileLoader("setup_channel_egress", "scripts/setup-channel-egress")
spec = importlib.util.spec_from_loader(loader.name, loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

assert mod.wait_timeout(30) == 180
assert mod.wait_timeout(180) == 210
assert mod.wait_timeout(600) == 630

# Real TimeoutExpired formatting never leaks args, stdout, or stderr.
try:
    mod.run([sys.executable, "-c", "import sys, time; print('secret-stdout', flush=True); print('secret-stderr', file=sys.stderr, flush=True); time.sleep(5)", "--secret-arg"], timeout=0.05)
    raise AssertionError("expected TimeoutExpired")
except subprocess.TimeoutExpired as exc:
    formatted = mod.format_error(exc)
    assert "timed out after 0.05s" in formatted, formatted
    assert "secret-" not in formatted, formatted

# FileNotFoundError names only yq/kubectl basenames; other paths stay redacted.
assert mod.format_error(FileNotFoundError(errno.ENOENT, "missing", "/opt/secret-dir/yq")) == "yq is required on PATH"
assert mod.format_error(FileNotFoundError(errno.ENOENT, "missing", "/opt/secret-dir/kubectl")) == "kubectl is required on PATH"
generic = "prerequisite operation failed; inspect the selected dependency and any reported probe namespace"
assert mod.format_error(FileNotFoundError(errno.ENOENT, "missing", "/tmp/secret-tmpdir")) == generic
assert mod.format_error(ValueError("secret-value")) == generic
assert mod.format_error(KeyError("secret-key")) == generic

# main() and probe() pass max(180, timeout_seconds + 30) to wait and rollout status.
values_path = sys.argv[1]
recorded = []
def fake_subprocess_run(args, input=None, capture_output=False, text=False, timeout=None):
    recorded.append((list(args), timeout))
    if args[0] == "yq" and args[-1] == values_path:
        out = json.dumps({"channelEgress": {"enabled": True, "excludedCidrs": ["10.42.0.0/16"]}})
    elif args[0] == "yq":
        out = json.dumps({"extensionApis": {"enableEnvoyPatchPolicy": True}})
    elif "get" in args and "nodes" in args:
        out = json.dumps({"items": []})
    elif "get" in args and "servicecidrs" in args:
        out = json.dumps({"items": []})
    elif "get" in args and "namespace" in args:
        out = json.dumps({"metadata": {"name": "envoy-gateway-system"}})
    elif "get" in args and "deployment" in args:
        out = json.dumps({"spec": {"template": {"spec": {"containers": [{"image": f"envoyproxy/gateway:{mod.VERSION}"}]}}}})
    elif "get" in args and "configmap" in args:
        out = json.dumps({"data": {"envoy-gateway.yaml": "extensionApis: {enableEnvoyPatchPolicy: true}"}})
    elif "get" in args and "gatewayclass" in args:
        out = json.dumps({"spec": {"controllerName": "gateway.envoyproxy.io/gatewayclass-controller"}})
    else:
        out = ""
    return subprocess.CompletedProcess(args, 0, stdout=out, stderr="")

with mock.patch.object(mod.subprocess, "run", side_effect=fake_subprocess_run), \\
     mock.patch.object(mod, "probe") as fake_probe, \\
     mock.patch.object(sys, "argv", ["setup-channel-egress", "check", "--kubeconfig", "kc", "--context", "ctx", "--namespace", "oce-system", "--values", values_path, "--timeout-seconds", "600"]):
    mod.main()
fake_probe.assert_called_once()
assert fake_probe.call_args.args[3] == 600
wait_timeouts = [t for a, t in recorded if "wait" in a or ("rollout" in a and "status" in a)]
assert wait_timeouts and all(t == 630 for t in wait_timeouts), wait_timeouts
assert any(a[0] == "yq" and t == 180 for a, t in recorded), recorded

# probe() also forwards wait_timeout(timeout) to every wait call (including cleanup).
probe_recorded = []
def fake_probe_run(args, input=None, capture_output=False, text=False, timeout=None):
    probe_recorded.append((list(args), timeout))
    if "create" in args and "-o" in args and "json" in args:
        resource = json.loads(input)
        assert re.fullmatch(r"oce-channel-probe-[0-9a-f]{12}", resource["metadata"]["name"])
        uid = {"Namespace": "uid-ns", "NetworkPolicy": "uid-np"}[resource["kind"]]
        return subprocess.CompletedProcess(args, 0, stdout=json.dumps({"metadata": {"uid": uid}}), stderr="")
    if "get" in args and "pods" in args:
        return subprocess.CompletedProcess(args, 0, stdout=json.dumps({"items": []}), stderr="")
    return subprocess.CompletedProcess(args, 0, stdout="", stderr="")

with mock.patch.object(mod.subprocess, "run", side_effect=fake_probe_run):
    try:
        mod.probe(["kubectl"], "envoy-gateway-system", "eg", 600)
        raise AssertionError("expected RuntimeError from empty pods")
    except RuntimeError as exc:
        assert "exactly one owned Envoy Pod" in str(exc)
probe_waits = [(a[a.index("wait") + 1], a[-1], t) for a, t in probe_recorded if "wait" in a]
assert probe_waits == [(kind, "--timeout=600s", 630) for kind in ("gateway", "pod", "namespace", "pods", "networkpolicy")], probe_waits
`,
      valuesFile,
    ],
    { encoding: "utf8" },
  );
  assert.equal(unitCheck.status, 0, unitCheck.stderr);
});
