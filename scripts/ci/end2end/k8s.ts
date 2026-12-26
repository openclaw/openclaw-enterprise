import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { managedNamespaceName } from "../../../apps/controller/src/drivers/compute/kubernetes/namespace-name.ts";
import { caAndLeaf } from "../../../tests/helpers/certificates.ts";
import {
  createKubernetesClient,
  createKubernetesInstallationConfiguration,
  kubectlArguments,
  kubernetesHash,
} from "../../../tests/helpers/kubernetes-real.ts";
import { installProductionHelmControlPlane } from "../../../tests/helpers/production-helm-real.ts";
import { createProductionNetworkProbe } from "../../../tests/helpers/production-network-probe.ts";
import {
  type FixtureRun,
  runFixtureCommand,
} from "../../../tests/helpers/production-rehearsal-custody.ts";
import { postgresImage } from "../fixture-support-images.ts";
import { record } from "../records.ts";

const args = process.argv.slice(2);
assert.ok(args.length === 0 || (args.length === 1 && args[0] === "teardown"));
const {
  RUNNER_TEMP,
  GITHUB_RUN_ID,
  GITHUB_RUN_ATTEMPT,
  OCC_BOOTSTRAP_CLUSTER_UID: clusterUid,
} = process.env;
assert.ok(
  RUNNER_TEMP && RUNNER_TEMP.startsWith("/") && GITHUB_RUN_ID && /^[1-9]\d*$/.test(GITHUB_RUN_ID),
);
assert.equal(GITHUB_RUN_ATTEMPT, "1");
assert.ok(clusterUid && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(clusterUid));
const root = join(RUNNER_TEMP, "oce-k8s");
const directory = join(root, "installation");
const selection = { kubeconfigPath: join(root, "kubeconfig"), kubernetesContext: "default" };
assert.equal(process.env.KUBECONFIG, selection.kubeconfigPath);
const suffix = kubernetesHash(`${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}-${clusterUid}`);
const release = `bootstrap-${suffix}`;
const system = `oce-${release}`;
const databaseName = `openclaw_k8s_bootstrap_${suffix}`;
const tenantIdPattern = /^ns_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const retained = `oce-installation-secrets-${kubernetesHash(`${system}/${release}`, 15)}`;
const api = `openclaw-enterprise-api.${system}.svc`;

const run: FixtureRun = (command, argv, options) =>
  runFixtureCommand(command, argv, {
    timeout: 210_000,
    ...options,
    protectedInput: options?.input !== undefined,
  });
const target = kubectlArguments(selection, []);
const kube = (...argv: string[]) => run("kubectl", [...target, ...argv]);
const kubernetes = createKubernetesClient({ selection, kubectl: kube });
const { waitFor } = kubernetes;
const create = (manifest: object) =>
  run("kubectl", [...target, "create", "-f", "-", "-o", "jsonpath={.metadata.uid}"], {
    input: JSON.stringify(manifest),
  });

async function checkHost() {
  assert.equal(
    await kube("get", "namespace/kube-system", "-o", "jsonpath={.metadata.uid}"),
    clusterUid,
  );
}

async function checkEmpty() {
  await checkHost();
  const namespaces = await kube("get", "namespaces", "-o", "name");
  assert.deepEqual(namespaces.trim().split("\n").sort(), [
    "namespace/default",
    "namespace/kube-node-lease",
    "namespace/kube-public",
    "namespace/kube-system",
  ]);
  assert.doesNotMatch(
    await kube("get", "clusterroles,clusterrolebindings", "-o", "name"),
    /-openclaw-/,
  );
  const selector = "app.kubernetes.io/name=openclaw-enterprise";
  assert.equal(
    (await kube("get", "deployments,services", "-A", "-l", selector, "-o", "name")).trim(),
    "",
  );
  assert.equal((await kube("get", "pv", "-o", "name")).trim(), "");
}

// Helm keeps the secret store. The worker creates the tenant asynchronously.
// Record their UIDs on first observation, including during partial-install cleanup.
async function ownedNamespace(name: string, namespaceId?: string) {
  const result = await kube("get", "namespace", name, "--ignore-not-found", "-o", "json");
  if (!result.trim()) {
    return undefined;
  }
  const metadata = record(record(JSON.parse(result)).metadata);
  const { uid } = metadata;
  assert.ok(typeof uid === "string" && uid);
  if (name === system) {
    assert.equal(record(metadata.labels)["oce-test"], suffix);
  } else if (name === retained) {
    const annotations = record(metadata.annotations);
    assert.equal(annotations["meta.helm.sh/release-name"], release);
    assert.equal(annotations["meta.helm.sh/release-namespace"], system);
    assert.equal(annotations["helm.sh/resource-policy"], "keep");
  } else {
    assert.ok(namespaceId && name === managedNamespaceName(namespaceId));
    const labels = record(metadata.labels);
    assert.equal(labels["app.kubernetes.io/managed-by"], "openclaw-enterprise");
    assert.equal(labels["openclaw.dev/namespace"], namespaceId);
    assert.notEqual(record(metadata.annotations)["openclaw.dev/namespace-lifecycle"], "external");
    assert.equal(labels["openclaw.dev/gateway-namespace"], namespaceId);
    assert.equal(record(metadata.annotations)["openclaw.dev/namespace-id"], namespaceId);
  }
  const receipt = join(directory, name + ".uid");
  // The first observer records the UID. Later observations must match it.
  try {
    await writeFile(receipt, uid, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
      throw error;
    }
    assert.equal(await readFile(receipt, "utf8"), uid, `Replaced namespace ${name}`);
  }
  return uid;
}

function markStage(stage: "helm" | "doctor" | "network" | "operator" | "evidence") {
  return writeFile(join(root, "stage"), stage, { mode: 0o600 });
}

async function install(controller: string, runtime: string) {
  await checkEmpty();
  await mkdir(directory, { mode: 0o700 });
  const systemUid = await create({
    apiVersion: "v1",
    kind: "Namespace",
    metadata: { name: system, labels: { "oce-test": suffix } },
  });
  assert.ok(systemUid);
  await writeFile(join(directory, system + ".uid"), systemUid, { flag: "wx", mode: 0o600 });

  const databaseHost = `postgres.${system}.svc.cluster.local`;
  const tls = await caAndLeaf(directory, {
    caName: "Bootstrap database CA",
    commonName: databaseHost,
    subjectAltName: `DNS:${databaseHost}`,
  });
  const databaseTLS = { caSecretName: "database-ca", serverSecretName: "database-server" };
  const createSecret = ["-n", system, "create", "secret", "generic"];
  await kube(...createSecret, databaseTLS.caSecretName, `--from-file=ca.pem=${tls.caPath}`);
  await kube(
    ...createSecret,
    databaseTLS.serverSecretName,
    `--from-file=server.pem=${tls.certPath}`,
    `--from-file=server.key=${tls.keyPath}`,
  );

  const configuration = createKubernetesInstallationConfiguration({
    authentication: { mode: "inCluster" },
    platformNamespace: system,
    cluster: release,
    gatewayImage: runtime,
    codexImage: runtime,
  });
  Object.assign(configuration.drivers, { token_service: { id: "occ", configuration: {} } });
  await markStage("helm");
  const { serviceKey } = await installProductionHelmControlPlane({
    selection,
    namespace: system,
    directory,
    release,
    suffix,
    configuration,
    images: { controller, postgres: postgresImage },
    databaseTLS,
    databaseName,
    authBaseURL: "https://bootstrap.example.invalid",
    agentNativeAdminDomain: "agents.example.invalid",
    installationName: release,
    apiClients: [{ namespace: system, podLabels: { app: "operator" } }],
    run,
    kubernetes,
    createSecretValue: () => randomBytes(32).toString("hex"),
    record: (message) => {
      process.stdout.write(message + "\n");
    },
  });
  await markStage("doctor");
  assert.ok(await ownedNamespace(retained));
  // Check the original migration and bootstrap Job against the CLI receipt.
  await run(join(directory, "occ"), [
    "installation",
    "doctor",
    "--receipt",
    join(directory, "install-receipt"),
    "--release",
    release,
    "--kube-namespace",
    system,
    ...target,
  ]);
  return { serviceKey, systemUid };
}

async function verifyNetwork(controller: string) {
  for (const name of ["operator", "unapproved"]) {
    await create({
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name, namespace: system, labels: { app: name } },
      spec: {
        automountServiceAccountToken: false,
        terminationGracePeriodSeconds: 1,
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [
          {
            name: "node",
            image: controller,
            imagePullPolicy: "Never",
            command: ["node", "-e", "setInterval(() => {}, 60000)"],
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
              readOnlyRootFilesystem: true,
            },
          },
        ],
      },
    });
    await kube("-n", system, "wait", "--for=condition=Ready", `pod/${name}`, "--timeout=120s");
  }
  // The same API must be reachable from the operator before and after both denials.
  const probe = await createProductionNetworkProbe({
    kubectl: kube,
    waitFor,
    diagnostic: (message) => process.stdout.write(message + "\n"),
    sources: { operator: { namespace: system }, unapproved: { namespace: system } },
    targets: { api: { host: api, port: 8080 } },
  });
  await probe.verify({ source: "unapproved", deny: ["api"], controlSource: "operator" }, false);
}

async function verifyOperator(serviceKey: string) {
  const read = async (path: string) => {
    const script = `
      import { readFileSync } from "node:fs";
      const response = await fetch(process.argv[1], {
        headers: { "x-api-key": readFileSync(0, "utf8") },
        redirect: "error", signal: AbortSignal.timeout(10000)
      });
      if (response.status !== 200) throw Error(String(response.status));
      process.stdout.write(JSON.stringify((await response.json()).data));
    `;
    const exec = [...target, "-n", system, "exec", "-i", "operator", "--"];
    const url = `http://${api}:8080${path}`;
    const result = await run(
      "kubectl",
      [...exec, "node", "--input-type=module", "-e", script, url],
      {
        input: serviceKey,
      },
    );
    return JSON.parse(result) as unknown;
  };
  const installation = record(await read("/installation"));
  assert.equal(installation.name, release);
  assert.ok(
    typeof installation.id === "string" &&
      /^ins_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        installation.id,
      ),
  );
  const namespaces = await read("/namespaces");
  assert.ok(Array.isArray(namespaces) && namespaces.length === 1);
  const { name, id } = record(namespaces[0]);
  assert.equal(name, "default");
  assert.ok(typeof id === "string" && tenantIdPattern.test(id));
  await writeFile(join(directory, "tenant-id"), id, { flag: "wx", mode: 0o600 });
  const tenant = managedNamespaceName(id);
  const tenantUid = await waitFor("default tenant", () => ownedNamespace(tenant, id));

  // The single-cluster profile binds all three roles in one backing namespace.
  for (const role of ["api", "configuration", "worker"]) {
    const account = role === "worker" ? "worker" : "api";
    await kube(
      "-n",
      tenant,
      "create",
      "rolebinding",
      `bootstrap-${role}`,
      `--clusterrole=${release}-openclaw-tenant-${role}`,
      `--serviceaccount=${system}:openclaw-enterprise-${account}`,
    );
  }
  await waitFor("default namespace ready", async () => {
    const current = record(await read(`/namespaces/${id}`));
    assert.equal(current.id, id);
    assert.ok(current.status === "provisioning" || current.status === "ready");
    return current.status === "ready";
  });
  for (const account of ["api", "worker"]) {
    for (const [namespace, expected] of [
      [tenant, "yes"],
      ["default", "no"],
    ] as const) {
      const user = `system:serviceaccount:${system}:openclaw-enterprise-${account}`;
      const review = ["auth", "can-i", "get", "secrets", "--as", user];
      const result = await run("kubectl", [...target, "-n", namespace, ...review], {
        allowFailure: true,
      });
      assert.equal(result.trim(), expected);
    }
  }
  return { installationId: installation.id, namespaceId: id, tenantUid };
}

async function removeNamespace(name: string, uid: string) {
  const raw = `--raw=/api/v1/namespaces/${name}`;
  await run("kubectl", [...target, "delete", raw, "-f", "-"], {
    input: JSON.stringify({ apiVersion: "v1", kind: "DeleteOptions", preconditions: { uid } }),
  });
  await kube("wait", "--for=delete", "--timeout=120s", `namespace/${name}`);
}

async function removeTenant() {
  const path = join(directory, "tenant-id");
  let id: string;
  if (existsSync(path)) {
    id = await readFile(path, "utf8");
  } else {
    // A failed install may start the worker before the API answers. Recover its
    // default ID from this run's database, never from another namespace's label.
    const tenants = await kube("get", "namespaces", "-l", "openclaw.dev/namespace", "-o", "name");
    if (!tenants.trim()) {
      return;
    }
    const query = "SELECT id FROM occ.namespaces WHERE name = 'default'";
    const exec = ["-n", system, "exec", "postgres", "--", "psql", "-XAt", "-U", "occ_app"];
    id = (await kube(...exec, "-d", databaseName, "-c", query)).trim();
  }
  assert.match(id, tenantIdPattern);
  const tenant = managedNamespaceName(id);
  const uid = await ownedNamespace(tenant, id);
  if (uid) {
    await removeNamespace(tenant, uid);
  }
}

async function teardown() {
  await checkHost();
  if (!existsSync(directory)) {
    return checkEmpty();
  }
  const systemUid = await ownedNamespace(system);
  if (!systemUid) {
    return checkEmpty();
  }
  const errors: unknown[] = [];
  const attempt = async (operation: () => Promise<unknown>) => {
    try {
      await operation();
    } catch (error) {
      errors.push(error);
    }
  };
  // Helm removes roles in the retained namespace. Validate ownership first.
  const retainedUid = await ownedNamespace(retained);
  const uninstall = (name: string) =>
    run(
      "helm",
      [
        "uninstall",
        name,
        `--kubeconfig=${selection.kubeconfigPath}`,
        `--kube-context=${selection.kubernetesContext}`,
        `--namespace=${system}`,
        "--ignore-not-found",
        "--wait",
        "--timeout=120s",
      ],
      { timeout: 150_000 },
    );
  // Stop the worker before resolving a tenant from a partial install.
  await attempt(() => uninstall(release));
  await attempt(removeTenant);
  await attempt(() => uninstall(`${release}-postgres`));
  if (retainedUid) {
    await attempt(() => removeNamespace(retained, retainedUid));
  }
  await attempt(() => removeNamespace(system, systemUid));
  await attempt(() =>
    waitFor(
      "PostgreSQL volume deleted",
      async () => !(await kube("get", "pv", "-o", "name")).trim(),
      120_000,
    ),
  );
  await attempt(checkEmpty);
  if (errors.length) {
    throw new AggregateError(errors, "Bootstrap cleanup failed");
  }
}

if (args[0] === "teardown") {
  await teardown();
} else {
  const { OCC_DEVELOPMENT_CONTROLLER_IMAGE: controller, OCC_KUBERNETES_RUNTIME_IMAGE: runtime } =
    process.env;
  assert.ok(
    controller && /^127\.0\.0\.1:\d+\/oce-controller@sha256:[0-9a-f]{64}$/.test(controller),
  );
  assert.ok(runtime && /^127\.0\.0\.1:\d+\/oce-runtime@sha256:[0-9a-f]{64}$/.test(runtime));
  assert.equal(controller.split("/")[0], runtime.split("/")[0]);
  const { serviceKey, systemUid } = await install(controller, runtime);
  await markStage("network");
  await verifyNetwork(controller);
  await markStage("operator");
  const evidence = await verifyOperator(serviceKey);
  await markStage("evidence");
  await writeFile(
    join(root, "evidence.json"),
    JSON.stringify({ clusterUid, systemUid, ...evidence }),
    { flag: "wx", mode: 0o600 },
  );
}
