import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { commandCalls, writeCommand } from "../helpers/fake-commands.ts";

const clusterArn = "arn:aws:eks:us-west-2:123456789012:cluster/oce-test";
const endpoint = "https://eks.example.test";
const ca = Buffer.from("fixture authority").toString("base64");

function runPrerequisites(args: readonly string[], env: NodeJS.ProcessEnv) {
  const result = spawnSync(
    process.execPath,
    ["scripts/diagnose-kubernetes-prerequisites.ts", ...args],
    { encoding: "utf8", timeout: 15_000, env },
  );
  assert.ifError(result.error);
  return result;
}

test("standalone prerequisite help explains both commands without tools or configuration", () => {
  for (const flag of ["-h", "--help"]) {
    const result = runPrerequisites([flag], { PATH: "" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /--config FILE \[--json\]/u);
    assert.match(result.stdout, /--inventory-eks CLUSTER_ARN --kubeconfig FILE --context NAME/u);
    assert.match(result.stdout, /KUBERC to the absolute path/u);
    assert.match(result.stdout, /--require-kuberc to stop if the path is missing/u);
  }
});

test("prerequisite argument errors give directions without quoting private inputs", () => {
  const privateInput = "private-argument";
  for (const [args, reason] of [
    [[`--${privateInput}`], /--help/u],
    [[privateInput], /--help/u],
    [["--config"], /--help/u],
    [["--config", privateInput, "--help"], /--help/u],
    [["--config", privateInput, "--inventory-eks", clusterArn], /Choose either/u],
    [["--inventory-eks", clusterArn, "--eks-inventory", privateInput], /Choose either/u],
    [["--config", `/dev/null/${privateInput}`], /readable JSON plan/u],
    [
      ["--inventory-eks", clusterArn, "--context", privateInput],
      /--kubeconfig FILE and --context NAME/u,
    ],
    [
      ["--inventory-eks", privateInput, "--kubeconfig", privateInput, "--context", "test"],
      /full ARN/u,
    ],
  ] as const) {
    const result = runPrerequisites(args, { PATH: "" });
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, reason);
    assert.ok(!result.stderr.includes(privateInput));
  }
});

async function rejectedInventory(
  t: TestContext,
  fault: "wrong-ca" | "ec2-page" | "preferences-managed",
) {
  const directory = await mkdtemp(join(tmpdir(), "oce-address-inventory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const awsLog = join(directory, "provider-reads");
  const proxyLog = join(directory, "api-reads");
  const kubeconfig = join(directory, "kubeconfig");
  const helpers = { interpreter: process.execPath };
  await writeCommand(
    directory,
    "aws",
    `const { appendFileSync } = require("node:fs");
const [service, operation, ...args] = process.argv.slice(2);
appendFileSync(${JSON.stringify(awsLog)}, service + " " + operation + "\\n");
if (!args.includes("--region") || args[args.indexOf("--region") + 1] !== "us-west-2") process.exit(9);
if (service === "eks" && args[args.indexOf("--name") + 1] !== "oce-test") process.exit(9);
if (service === "ec2" && !["Name=vpc-id,Values=vpc-1234", "Name=group-id,Values=sg-abcd",
    "Name=description,Values=Amazon EKS oce-test"].every((filter) => args.includes(filter))) process.exit(9);
const responses = {
  "sts get-caller-identity": { Account: "123456789012" },
  "eks describe-cluster": { cluster: {
    arn: ${JSON.stringify(clusterArn)},
    name: "oce-test",
    endpoint: ${JSON.stringify(endpoint)},
    certificateAuthority: { data: ${JSON.stringify(ca)} },
    resourcesVpcConfig: { vpcId: "vpc-1234", clusterSecurityGroupId: "sg-abcd" },
  } },
  "ec2 describe-network-interfaces": {
    NetworkInterfaces: [{ PrivateIpAddresses: [{ PrivateIpAddress: "10.1.2.2" }] }],
    ...(process.env.FAULT === "ec2-page" ? { NextToken: "pending" } : {}),
  },
};
const response = responses[service + " " + operation];
if (!response) process.exit(10);
process.stdout.write(JSON.stringify(response));`,
    helpers,
  );
  // These cases supply only the local kubeconfig view. In the genuine transport
  // suite, real kubectl supplies both the view and API responses over TLS.
  await writeCommand(
    directory,
    "kubectl",
    `const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (!args.includes("config")) {
  appendFileSync(${JSON.stringify(proxyLog)}, "attempted API read\\n");
  process.exit(11);
}
if (args[1] !== ${JSON.stringify(kubeconfig)} || args[3] !== "oce-test") process.exit(12);
process.stdout.write(JSON.stringify({
  "current-context": "oce-test",
  clusters: [{ cluster: {
    server: ${JSON.stringify(endpoint)},
    "certificate-authority-data": process.env.FAULT === "wrong-ca" ? "different" : ${JSON.stringify(ca)},
  } }],
  users: [{ user: { exec: { command: "aws" } } }],
}));`,
    helpers,
  );
  const stderr = expectInventoryFailure(kubeconfig, {
    PATH: directory,
    FAULT: fault,
    ...(fault === "preferences-managed" ? {} : { KUBECTL_KUBERC: "false" }),
  });
  return { stderr, awsLog, proxyLog };
}

function expectInventoryFailure(kubeconfig: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  const result = runPrerequisites(
    ["--inventory-eks", clusterArn, "--kubeconfig", kubeconfig, "--context", "oce-test", ...args],
    env,
  );
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, "");
  return result.stderr;
}

test("EKS inventory refuses mixed-cluster and partial provider observations", async (t) => {
  await t.test("wrong-ca", async (child) => {
    const { stderr, awsLog, proxyLog } = await rejectedInventory(child, "wrong-ca");
    assert.match(stderr, /eks-cluster-identity:.*TLS endpoint or CA/u);
    assert.match(
      stderr,
      /^ +Next: Verify the named EKS cluster and selected kubeconfig endpoint or tunnel TLS server name;/mu,
    );
    assert.equal(await readFile(awsLog, "utf8"), "sts get-caller-identity\neks describe-cluster\n");
    // A mismatched CA must stop collection before any Kubernetes API read.
    await assert.rejects(readFile(proxyLog), { code: "ENOENT" });
  });
  await t.test("ec2-page", async (child) => {
    const { stderr, awsLog } = await rejectedInventory(child, "ec2-page");
    assert.match(stderr, /webhook-addresses:.*inventory is incomplete/u);
    assert.equal(
      await readFile(awsLog, "utf8"),
      "sts get-caller-identity\neks describe-cluster\nec2 describe-network-interfaces\n",
    );
  });
});

test("EKS inventory requires the credential owner's opt-in before provider or API reads", async (t) => {
  const { stderr, awsLog, proxyLog } = await rejectedInventory(t, "preferences-managed");
  assert.match(stderr, /requires explicit KUBECTL_KUBERC=false/u);
  await assert.rejects(readFile(awsLog), { code: "ENOENT" });
  await assert.rejects(readFile(proxyLog), { code: "ENOENT" });
});

const denyAll = {
  apiVersion: "kubectl.config.k8s.io/v1beta1",
  kind: "Preference",
  credentialPluginPolicy: "DenyAll",
};

test("a saved EKS inventory must agree with the independent plan before any command runs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-saved-inventory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = join(directory, "commands");
  for (const name of ["aws", "kubectl"]) {
    await writeCommand(directory, name, "exit 1", { log: calls });
  }
  const config = join(directory, "plan");
  const saved = join(directory, "inventory");
  const plan = {
    kubeconfig: join(directory, "private-kubeconfig"),
    context: "oce-test",
    namespace: "default",
    gatewayClass: { name: "eg", controllerName: "example.test/controller" },
    controllers: [{ namespace: "default", name: "controller" }],
    crds: [{ name: "gatewayclasses.gateway.networking.k8s.io", version: "v1" }],
    eks: { clusterArn },
  };
  const inventory = {
    context: plan.context,
    checkedAt: "2026-11-03T12:34:56.789Z",
    apiCidrs: ["10.0.0.1/32"],
    eks: { clusterArn, webhookCidrs: ["10.0.0.2/32"] },
  };
  for (const [input, savedInventory, reason] of [
    [plan, { ...inventory, context: "another" }, /context/u],
    [
      plan,
      { ...inventory, eks: { ...inventory.eks, clusterArn: clusterArn + "-other" } },
      /clusterArn/u,
    ],
    [{ ...plan, eks: undefined }, inventory, /clusterArn/u],
    [{ ...plan, apiCidrs: inventory.apiCidrs }, inventory, /omit.*apiCidrs/iu],
    [{ ...plan, eks: inventory.eks }, inventory, /omit.*webhookCidrs/iu],
    [plan, { ...inventory, apiCidrs: ["10.0.0.0/24"] }, /apiCidrs/u],
    [plan, { ...inventory, apiCidrs: undefined }, /apiCidrs/u],
    [plan, { ...inventory, eks: { clusterArn } }, /webhookCidrs/u],
    [plan, { ...inventory, checkedAt: "invalid" }, /checkedAt/u],
    [plan, null, /inventory/u],
  ] as const) {
    await writeFile(config, JSON.stringify(input));
    await writeFile(saved, JSON.stringify(savedInventory));
    const result = runPrerequisites(["--config", config, "--eks-inventory", saved, "--json"], {
      PATH: directory,
    });
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, reason);
    await assert.rejects(readFile(calls), { code: "ENOENT" });
  }
  await writeFile(saved, "{private-incomplete-inventory");
  // Missing and malformed inventory files must fail before either client starts.
  for (const path of [saved, join(directory, "missing-inventory")]) {
    const invalid = runPrerequisites(["--config", config, "--eks-inventory", path], {
      PATH: directory,
    });
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /readable --inventory-eks JSON/u);
    assert.doesNotMatch(invalid.stderr, /private-incomplete-inventory/u);
    await assert.rejects(readFile(calls), { code: "ENOENT" });
  }
});

test("required kuberc rejects invalid policy or a conflicting opt-out before any command runs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-inventory-policy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = join(directory, "commands");
  for (const name of ["aws", "kubectl"]) {
    await writeCommand(directory, name, "exit 1", { log: calls });
  }
  const path = join(directory, "kuberc");
  const valid = JSON.stringify(denyAll);
  async function expectRefusal(selection: string, gate: string | undefined, reason: RegExp) {
    const stderr = expectInventoryFailure(join(directory, "kubeconfig"), {
      PATH: directory,
      KUBERC: selection,
      KUBECTL_KUBERC: gate,
    });
    assert.match(stderr, reason);
    await assert.rejects(readFile(calls), { code: "ENOENT" });
  }

  // An inherited opt-out cannot override even an empty or relative selection.
  for (const [selection, gate] of [
    ["", "false"],
    ["policy.json", "false"],
    ["off", "true"],
  ] as const) {
    await expectRefusal(selection, gate, /requires an absolute KUBERC path/u);
  }
  for (const contents of [
    valid.slice(0, -1),
    `{"credentialPluginPolicy":"AllowAll",${valid.slice(1)}`,
    JSON.stringify({
      ...denyAll,
      defaults: [{ command: "proxy", options: [{ name: "address", default: "0.0.0.0" }] }],
    }),
    JSON.stringify({
      ...denyAll,
      credentialPluginPolicy: "Allowlist",
      credentialPluginAllowlist: [{ command: "aws" }],
    }),
  ]) {
    await writeFile(path, contents);
    await expectRefusal(path, undefined, /policy-only/u);
  }
  await writeFile(path, valid);
  await expectRefusal(path, "false", /KUBECTL_KUBERC unset or true/u);
});

test("required kuberc rejects unqualified kubectl releases and platforms before reading the selected context", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "oce-inventory-client-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const policy = join(directory, "kuberc");
  await writeFile(policy, JSON.stringify(denyAll));
  // Only the client version probe should run. Genuine supported clients exercise
  // both plugin policies in the installation prerequisite transport suite.
  const calls = join(directory, "commands");
  await writeCommand(directory, "kubectl", `printf '%s\\n' "$CLIENT_VERSION"`, { log: calls });
  await writeCommand(directory, "aws", "exit 1", { log: calls });
  const client = {
    major: "1",
    minor: "36",
    gitVersion: "v1.36.4",
    gitTreeState: "clean",
    platform: "linux/amd64",
  };
  for (const change of [
    { gitVersion: "v1.36.5" },
    { minor: "35", gitVersion: "v1.35.1" },
    { platform: "linux/arm64" },
    { platform: "darwin/amd64" },
  ]) {
    await rm(calls, { force: true });
    const stderr = expectInventoryFailure(
      join(directory, "kubeconfig"),
      {
        PATH: directory,
        KUBERC: policy,
        CLIENT_VERSION: JSON.stringify({ clientVersion: { ...client, ...change } }),
      },
      "--require-kuberc",
    );
    const [probe, ...laterCalls] = await commandCalls(calls);
    assert.ok(probe?.includes("--kubeconfig /dev/null version --client"));
    assert.deepEqual(laterCalls, [], JSON.stringify(change));
    assert.match(stderr, /stock kubectl/u);
  }
});
