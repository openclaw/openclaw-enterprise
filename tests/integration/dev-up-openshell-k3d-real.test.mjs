import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test, { after } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  inspectVerifierImage,
  withRegistryVerifierImage,
} from "../helpers/gateway-verifier-image.mjs";
import { verifyPreloadedAgentSandbox } from "../../scripts/ci/agent-sandbox.ts";
import { failureSecrets, redactLogLine } from "../../scripts/ci/failure-redaction.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import {
  assertOpenShellOwnerModelSelection,
  preflightOpenShellOwnerBrowser,
  verifyOpenShellOwnerSession,
} from "../helpers/openshell-owner-session.mjs";
import { firstAgentComposeImages } from "../helpers/local-first-agent-stack.mjs";
import { localOpenShellGatewayOptions } from "../helpers/local-openshell-gateway.mjs";
import {
  verifyGatewayTargetVersion,
  verifyGatewayVersionRefusals,
  verifyGatewayVersionStopProgress,
  verifyUncommissionedGatewayVersion,
} from "../helpers/gateway-import-version.ts";
import {
  verifyAgentCoveredIncludes,
  verifySharedAndLegacyIncludes,
  verifyArchivedIncludes,
  verifyWorkspaceCoveredIncludes,
} from "../helpers/gateway-import-includes.mjs";
import { verifyGatewayImportSource } from "../helpers/gateway-import-source.mjs";
import { availablePort } from "../helpers/available-port.ts";
import { attachDevUpStartupDisposition } from "../helpers/dev-up-startup-disposition.ts";
import { waitForKubectlForwardPort } from "../helpers/kubectl-forward-port.ts";
import { ownPortForward } from "../helpers/port-forward-cleanup.ts";

const { loadYaml } = createRequire(new URL("../../apps/controller/package.json", import.meta.url))(
  "@kubernetes/client-node",
);

const execute = promisify(execFile);
const repository = resolve(import.meta.dirname, "../..");
const occ = join(repository, "bin", "occ");
const devUp = join(repository, "scripts", "dev-up");
const devDown = join(repository, "scripts", "dev-down");
const selected = process.env.OCC_TEST_DEV_UP_OPENSHELL_REAL === "1";
const composeSelected = process.env.OCC_TEST_DEV_UP_OPENSHELL_COMPOSE_REAL === "1";

function assertStockOpenShellImages() {
  for (const selector of [
    "GATEWAY_IMAGE",
    "SANDBOX_IMAGE",
    "SUPERVISOR_IMAGE",
    "SOURCE_REVISION",
  ]) {
    const name = `OCC_DEVELOPMENT_OPENSHELL_${selector}`;
    assert.ok(
      process.env[name] === undefined,
      `The stock OpenShell fixture requires ${name} to be unset.`,
    );
  }
}

async function startDevelopment(environment, args = []) {
  try {
    return await execute(devUp, args, {
      cwd: repository,
      env: environment,
      timeout: 1_100_000,
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    // Image-build progress can fill the reporter's budget before the actual startup error.
    const secrets = failureSecrets([environment]);
    const tail = String(error.stderr ?? error.message)
      .split("\n")
      .slice(-80)
      .map((line) => redactLogLine(line, secrets, 800))
      .join("\n");
    // Node's direct test reporter would print the raw subprocess output from a cause.
    const failure = new Error(`OpenShell development startup failed:\n${tail}`);
    attachDevUpStartupDisposition(failure, error);
    throw failure;
  }
}

async function forwardGateway(t, kubectl, environment, namespace) {
  // A released port can be taken by another listener before kubectl binds it.
  const child = spawn(
    "kubectl",
    [
      ...kubectl,
      "port-forward",
      "--namespace",
      namespace,
      "--address",
      "127.0.0.1",
      "service/openshell-gateway",
      "0:8080",
    ],
    { cwd: repository, env: environment, stdio: ["ignore", "pipe", "ignore"] },
  );
  const { close } = ownPortForward(child);
  t.after(close);
  return { port: await waitForKubectlForwardPort(child), close };
}

async function waitForNamespaceReady(environment, apiPort, keyPath, namespaceId) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    const result = await execute(occ, ["namespace", "get", namespaceId, "--output", "json"], {
      cwd: repository,
      env: {
        ...environment,
        OCC_URL: `http://127.0.0.1:${apiPort}`,
        OCC_SERVICE_KEY_FILE: keyPath,
      },
      maxBuffer: 4 * 1024 * 1024,
    });
    const namespace = JSON.parse(result.stdout);
    if (namespace.status === "ready") {
      return namespace;
    }
    if (namespace.status === "failed") {
      throw new Error(`OCC Namespace ${namespaceId} failed reconciliation.`);
    }
    await delay(500);
  }
  throw new Error(`OCC Namespace ${namespaceId} did not become ready.`);
}

// Forward only the CLI's three calls to this test's real OCC. The report alone
// cannot prove which optional values were in the draft that OCC accepted.
async function observeGatewayDraft(
  apiPort,
  namespaceId,
  marker,
  verbosity,
  run,
  thinking,
  expectLocalRefusal = false,
) {
  const namespace = "/namespaces/" + namespaceId;
  const allowed = new Set([
    "GET " + namespace,
    "GET " + namespace + "/agent-capabilities",
    "POST " + namespace + "/agents/validate",
  ]);
  const requests = [];
  const observations = [];
  const server = createServer((req, res) => {
    const operation = req.method + " " + req.url;
    requests.push(operation);
    if (!allowed.has(operation) || (expectLocalRefusal && req.method !== "GET")) {
      res.destroy();
      return;
    }
    const target = httpRequest(
      {
        hostname: "127.0.0.1",
        port: apiPort,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: "127.0.0.1:" + apiPort },
      },
      (upstream) => {
        res.writeHead(upstream.statusCode, upstream.headers);
        upstream.pipe(res);
      },
    );
    target.on("error", () => res.destroy());
    req.on("error", () => target.destroy());
    if (req.method === "POST") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          const defaults = JSON.parse(text).configuration.values.agents.defaults;
          observations.push(
            defaults.verboseDefault === verbosity &&
              (thinking === undefined || defaults.thinkingDefault === thinking) &&
              defaults.model === "openai/gpt-5.1" &&
              defaults.models[defaults.model].agentRuntime.id === "openclaw" &&
              !text.includes(marker) &&
              !text.includes("IMPORT_MARKER"),
          );
        } catch {
          observations.push(false);
        }
      });
    }
    req.pipe(target);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const result = await run("http://127.0.0.1:" + server.address().port);
    // An Installation read would reject ordinary Namespace creators before validation.
    if (expectLocalRefusal) {
      assert.deepEqual(requests, ["GET " + namespace, "GET " + namespace + "/agent-capabilities"]);
      assert.deepEqual(observations, []);
      return result;
    }
    assert.deepEqual(requests, [...allowed]);
    assert.deepEqual(
      observations,
      [true],
      "OCC must receive the effective preferences and no private marker",
    );
    return result;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function developmentEngineEnvironment(environment, state) {
  // Match the launcher's recorded endpoint, including Podman's selectors.
  const engineEnvironment = { ...environment, DOCKER_HOST: state.dockerHost };
  delete engineEnvironment.DOCKER_CONTEXT;
  delete engineEnvironment.DOCKER_TLS_VERIFY;
  delete engineEnvironment.DOCKER_CERT_PATH;
  if (state.containerEngine === "podman") {
    engineEnvironment.CONTAINER_HOST = state.dockerHost;
    engineEnvironment.CONTAINER_CONNECTION = "";
    engineEnvironment.OCC_CONTAINER_ENGINE_SOCKET = state.dockerHost.replace(/^unix:\/\//, "");
  }
  return engineEnvironment;
}

// Review actual stock backups in a separate home so a collision or custom
// workspace never changes the settings and Source fixtures.
// Check cleanup after the command (or an entire group with concurrent checks)
// settles, on success and refusal. Never enumerate private names in diagnostics.
async function withImportScratch(cwd, visit) {
  const scratch = await mkdtemp(join(cwd, "import-scratch-"));
  try {
    return await visit(basename(scratch));
  } finally {
    try {
      assert.equal((await readdir(scratch)).length, 0, "private import staging was not cleaned up");
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

async function verifyGatewayWorkspace({ root, verifierPath, inventory }) {
  const before = await inventory();
  const home = await mkdtemp(join(root, "review-home-"));
  const workspace = join(home, ".openclaw", "workspace");
  const source = { cwd: home, env: { PATH: verifierPath, HOME: home, OPENCLAW_HOME: home } };
  const core = (...args) => execute("openclaw", args, source);
  await core("setup", "--baseline");
  const marker = randomUUID();
  const nested = "docs/Release notes/Phase 2.md";
  const document = `# Progress: café\n\n- **Phase 2**: ${marker}\n`;
  const measurements = "12\n19\n27\n";
  const instruction = `Private startup note: ${randomUUID()}\n`;
  const markup = `<p>Meeting minutes: ${randomUUID()}</p>\n`;
  const hidden = `.private-${randomUUID()}`;
  await mkdir(join(workspace, "docs", "Release notes"), { recursive: true });
  await writeFile(join(workspace, nested), document);
  await writeFile(join(workspace, "docs", "measurements.txt"), measurements);
  await writeFile(join(workspace, "AGENTS.md"), instruction);
  await writeFile(join(workspace, "HEARTBEAT.md"), marker);
  await writeFile(join(workspace, hidden), marker);
  await writeFile(join(workspace, "docs", `.${marker}.md`), marker);
  // Private inventory names are metadata. The file contents remain private.
  const reviewable = ["Private cloud setup.md", `${randomUUID()}.md`];
  for (const name of reviewable) {
    await writeFile(join(workspace, "docs", name), document);
  }
  await writeFile(join(workspace, "docs", "overview.md"), markup);
  await writeFile(join(workspace, "docs", "Release notes", "USER.md"), marker);
  await writeFile(join(workspace, "docs", "runnable.txt"), marker, { mode: 0o700 });
  const capture = async (name) => {
    const archive = join(root, name + ".tar.gz");
    await core("backup", "create", "--verify", "--output", archive);
    return archive;
  };
  const review = (file, output = "json") =>
    withImportScratch(home, (TMPDIR) =>
      execute(occ, ["agent", "import", "--review-workspace", "--archive", file, "-o", output], {
        cwd: home,
        // The operator has not selected a destination or obtained an OCC key.
        env: { PATH: verifierPath, HOME: home, TMPDIR },
      }),
    );
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  const checkPrivateOutput = (text) => {
    for (const privateValue of [
      home,
      root,
      hidden,
      "HEARTBEAT.md",
      marker,
      digest(marker),
      "docs/overview.md",
      "Release notes/USER.md",
      "runnable.txt",
      measurements.trim(),
      markup.trim(),
      digest(markup),
      document.trim(),
      instruction.trim(),
    ]) {
      assert.ok(!text.includes(privateValue), "workspace review disclosed a private value");
    }
  };
  const archive = await capture("review");
  const reviewed = await review(archive);
  assert.equal(reviewed.stderr, "");
  checkPrivateOutput(reviewed.stdout);
  const report = JSON.parse(reviewed.stdout);
  assert.equal(report.imported, false);
  assert.ok(report.omittedFiles >= 6);
  assert.deepEqual(
    report.files.find((f) => f.path === "docs/measurements.txt"),
    {
      path: "docs/measurements.txt",
      bytes: Buffer.byteLength(measurements),
      sha256: digest(measurements),
      proposedDestination: "imported/measurements.txt",
      disposition: "document-not-selected",
    },
  );
  for (const name of reviewable) {
    const row = report.files.find((f) => f.path === `docs/${name}`);
    assert.equal(row?.proposedDestination, `imported/${name}`);
    assert.equal(row.disposition, "document-not-selected");
    assert.equal(row.sha256, digest(document));
  }
  assert.deepEqual(
    report.files.find((f) => f.path === nested),
    {
      path: nested,
      bytes: Buffer.byteLength(document),
      sha256: digest(document),
      proposedDestination: "imported/Release notes/Phase 2.md",
      disposition: "document-not-selected",
    },
  );
  assert.deepEqual(
    report.files.find((f) => f.path === "AGENTS.md"),
    {
      path: "AGENTS.md",
      bytes: Buffer.byteLength(instruction),
      sha256: digest(instruction),
      disposition: "bootstrap-omitted",
    },
  );
  const table = await review(archive, "table");
  assert.equal(table.stderr, "");
  checkPrivateOutput(table.stdout);
  assert.ok(
    table.stdout.includes("imported/Release notes/Phase 2.md") &&
      table.stdout.includes(digest(document)),
  );
  assert.ok(
    table.stdout.includes("bootstrap-omitted") && table.stdout.includes(digest(instruction)),
  );
  assert.deepEqual(await inventory(), before);

  // A directory with a document suffix counts as an entry, not as a file
  // or a collision. Adding it alone must leave the inventory unchanged.
  await mkdir(join(workspace, "docs", "Private notes.md"));
  const withDirectory = await review(await capture("document-directory"));
  assert.equal(withDirectory.stderr, "");
  checkPrivateOutput(withDirectory.stdout);
  assert.deepEqual(JSON.parse(withDirectory.stdout), report);

  // Documents with the same relative path in the two roots must not overwrite
  // each other. A separately configured workspace must not be mistaken for main.
  const refused = (pattern) => (error) => {
    assert.equal(error.stdout, "");
    checkPrivateOutput(error.stderr);
    assert.match(error.stderr, pattern);
    return true;
  };
  await mkdir(join(workspace, "memory", "Release notes"), { recursive: true });
  await writeFile(join(workspace, "memory", "Release notes", "Phase 2.md"), "Meeting notes\n");
  await assert.rejects(review(await capture("collision")), refused(/conflicting archive paths/u));
  const alternate = join(root, "alternate-workspace");
  await mkdir(alternate);
  await core("config", "set", "agents.entries.main.workspace", alternate);
  await assert.rejects(review(await capture("custom")), refused(/default main Agent/u));
  assert.deepEqual(await inventory(), before);
}

// Use the runtime already selected by dev up. A missing verifier must fail this
// named case, not silently skip import coverage or use a different host CLI.
async function gatewayVerifierPath(root, environment, state) {
  const engineEnvironment = developmentEngineEnvironment(environment, state);
  const engine = (...args) =>
    execute(state.containerEngine, args, {
      env: engineEnvironment,
      timeout: 120_000,
    });
  const image =
    environment.OCC_KUBERNETES_RUNTIME_IMAGE || "openclaw-enterprise-runtime:kubernetes-quickstart";
  const pin = JSON.parse(
    await readFile(join(repository, "deploy/runtime/openclaw-source.json"), "utf8"),
  );
  const local = await inspectVerifierImage(engine, image);
  if (local) {
    assert.equal(
      local.revision,
      pin.commit,
      "The backup verifier must match the pinned OpenClaw source",
    );
    return extract(local.id);
  }
  return withRegistryVerifierImage(
    { engine, root, environment: engineEnvironment, state, image, revision: pin.commit },
    extract,
  );
  async function extract(id) {
    const bin = await mkdtemp(join(root, "gateway-verifier-"));
    const { stdout: created } = await engine(
      "create",
      "--pull=never",
      "--network=none",
      id,
      "node",
      "--version",
    );
    const container = created.trim();
    assert.match(container, /^[a-f0-9]{64}$/u);
    try {
      await engine("cp", container + ":/app/node_modules/openclaw", join(bin, "package"));
      await symlink(join(bin, "package/openclaw.mjs"), join(bin, "openclaw"));
      await access(join(bin, "openclaw"), 1);
    } catch {
      throw new Error(
        "The selected runtime does not provide an executable OpenClaw backup verifier.",
      );
    } finally {
      await engine("rm", "-v", container);
    }
    return bin + ":" + process.env.PATH;
  }
}

async function verifyDevelopmentAgentSandbox(kubectl, environment, output, state) {
  const imports = [
    ...output.matchAll(
      /^OpenShell agent-sandbox-controller image: source=(\S+) containerd=(\S+)$/gm,
    ),
  ];
  assert.equal(imports.length, 1, "startup must report the exact Agent Sandbox import");
  const engineEnvironment = developmentEngineEnvironment(environment, state);
  await verifyPreloadedAgentSandbox({
    execFile: (file, args) =>
      execute(file, args, {
        cwd: repository,
        env: engineEnvironment,
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      }),
    kubectl,
    engine: state.containerEngine,
    ownedNodes: [`k3d-${state.cluster}-server-0`],
    source: imports[0][1],
    reference: imports[0][2],
  });
}

async function runGatewayProbe({
  directory,
  kubectl,
  environment,
  namespace,
  name,
  image,
  gatewayIP,
  port = 8080,
  labels,
}) {
  const manifestPath = join(directory, `${name}.json`);
  const connect = [
    "const net=require('node:net')",
    `const socket=net.connect(${port},process.argv[1])`,
    "const timer=setTimeout(()=>{socket.destroy();process.exit(2)},5000)",
    "socket.once('connect',()=>{clearTimeout(timer);socket.destroy();process.exit(0)})",
    "socket.once('error',()=>{clearTimeout(timer);process.exit(3)})",
  ].join(";");
  await writeFile(
    manifestPath,
    JSON.stringify({
      apiVersion: "v1",
      kind: "Pod",
      metadata: { name, namespace, labels },
      spec: {
        automountServiceAccountToken: false,
        restartPolicy: "Never",
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          runAsGroup: 1000,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [
          {
            name: "probe",
            image,
            imagePullPolicy: "Never",
            command: ["node", "-e", connect, gatewayIP],
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
            },
            resources: {
              requests: { cpu: "10m", memory: "16Mi" },
              limits: { cpu: "100m", memory: "64Mi" },
            },
          },
        ],
      },
    }),
    { mode: 0o600 },
  );
  await execute("kubectl", [...kubectl, "apply", "-f", manifestPath], {
    cwd: repository,
    env: environment,
  });
  try {
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const pod = JSON.parse(
        (
          await execute(
            "kubectl",
            [...kubectl, "get", "pod", name, "--namespace", namespace, "-o", "json"],
            { cwd: repository, env: environment, maxBuffer: 4 * 1024 * 1024 },
          )
        ).stdout,
      );
      if (["Succeeded", "Failed"].includes(pod.status.phase)) {
        return pod.status.phase;
      }
      await delay(250);
    }
    throw new Error(`Gateway network probe ${name} did not complete.`);
  } finally {
    await execute(
      "kubectl",
      [
        ...kubectl,
        "delete",
        "pod",
        name,
        "--namespace",
        namespace,
        "--ignore-not-found=true",
        "--wait=true",
        "--timeout=60s",
      ],
      { cwd: repository, env: environment },
    );
  }
}

async function verifyManagedDevelopmentInstallation(
  kubectl,
  environment,
  stateDirectory,
  namespace,
) {
  const installation = loadYaml(await readFile(join(stateDirectory, "installation.yaml"), "utf8"));
  const sandbox = installation.drivers.sandbox.configuration;
  assert.equal(Object.hasOwn(sandbox, "integrationMode"), false);
  assert.equal(Object.hasOwn(sandbox, "sandboxNamePrefix"), false);
  assert.equal(sandbox.kubernetes.sandboxDataMount.mountPath, "/sandbox/oce/workspace");
  const { stdout } = await execute(
    "helm",
    [
      "get",
      "values",
      "openshell-gateway",
      "--all",
      "-o",
      "json",
      "-n",
      namespace,
      ...kubectl.map((argument) => (argument === "--context" ? "--kube-context" : argument)),
    ],
    { cwd: repository, env: environment },
  );
  const values = JSON.parse(stdout);
  assert.equal(values.server.drivers.kubernetes.workspaceMode, "managed");
  assert.equal(values.server.drivers.kubernetes.allowDriverConfig, false);
  assert.equal(values.server.workspaceStorageClass, "occ-openshell-workspace");
  await execute(
    "kubectl",
    [...kubectl, "get", "storageclass", values.server.workspaceStorageClass],
    {
      cwd: repository,
      env: environment,
    },
  );
  return installation;
}

// Both top-level cases must work under the runner's exact-name filter. Share
// the setup promise (including a startup failure), never an earlier inventory.
let profile;
let stopProfile;
function kubernetesProfile() {
  profile ??= startKubernetesProfile();
  return profile;
}

// The Compose case owns a separate stack. Release Kubernetes before that case
// starts, or at file exit when either Kubernetes case runs by itself.
async function releaseKubernetesProfile() {
  const stop = stopProfile;
  stopProfile = undefined;
  await stop?.();
}
after(releaseKubernetesProfile);

async function startKubernetesProfile() {
  assertStockOpenShellImages();
  assertOpenShellOwnerModelSelection(process.env);
  await access(occ);
  // LocalSetup requires a canonical parent; macOS temporary roots may be symlinks.
  const root = await mkdtemp(join(await realpath(tmpdir()), "oce-dev-up-openshell-real-"));
  const stateDirectory = join(root, "state");
  const suffix = randomUUID().slice(0, 8);
  const cluster = `occ-dev-openshell-${suffix}`;
  const ports = new Set();
  while (ports.size < 3) {
    ports.add(await availablePort());
  }
  const [apiPort, kubernetesPort, browserPort] = ports;
  const environment = {
    ...process.env,
    OCC_DEVELOPMENT_BROWSER_PORT: String(browserPort),
    OPENCLAW_DEV_PORT: String(apiPort),
    OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
    OCC_DEVELOPMENT_CONTROL_PLANE: "kubernetes",
    OCC_DEVELOPMENT_SANDBOX_DRIVER: "openshell",
    OCC_DEVELOPMENT_CONTAINER_ENGINE: process.env.OCC_TEST_DEV_UP_CONTAINER_ENGINE ?? "docker",
    OCC_DEVELOPMENT_STATE_DIRECTORY: stateDirectory,
    OCC_DEVELOPMENT_KUBERNETES_CLUSTER: cluster,
    OCC_DEVELOPMENT_KUBERNETES_API_PORT: String(kubernetesPort),
    OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT:
      process.env.OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT ?? "1",
    OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: "600",
  };
  // This workflow must work without selecting static-inference enforcement.
  delete environment.OCC_DEVELOPMENT_PROTECTED_EGRESS;
  delete environment.OCC_DEVELOPMENT_OPENSHELL_HOST_GATEWAY_IP;
  delete environment.OCC_DEVELOPMENT_OPENSHELL_HELM_CHART;
  delete environment.OCC_DEVELOPMENT_OPENSHELL_AGENT_SANDBOX_MANIFEST;
  // Cleanup reuses the state and engine endpoint recorded by this invocation;
  // it must not discover or remove an unrelated cluster.
  stopProfile = async () => {
    if (!existsSync(stateDirectory)) {
      await rm(root, { recursive: true, force: true });
      return;
    }
    try {
      await execute(devDown, [], {
        cwd: repository,
        env: environment,
        timeout: 300_000,
        maxBuffer: 8 * 1024 * 1024,
      });
    } catch (error) {
      throw new Error(
        `OpenShell development cleanup failed; recovery state preserved at ${stateDirectory}.`,
        { cause: error },
      );
    }
    await rm(root, { recursive: true, force: true });
  };

  await preflightOpenShellOwnerBrowser(root, cluster);
  const result = await startDevelopment(environment);
  assert.match(result.stdout, /Sandbox Driver: openshell/);
  assert.match(result.stdout, /OpenClaw Enterprise development stack is ready/);

  // Observe the real resources created through the supported OCC lifecycle,
  // without substituting the test-only OpenShell projection bridge.
  const state = JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8"));
  assert.equal(state.cluster, cluster);
  assert.equal(state.sandboxDriver, "openshell");
  assert.equal(state.deploymentMode, "k3d");
  assert.equal(state.platformNamespace, "oce-system");
  assert.equal(existsSync(join(stateDirectory, "compose.yaml")), false);
  assert.equal(state.browserOrigin, `https://console.${cluster}.oce.localhost:${browserPort}`);
  const kubectl = [
    "--kubeconfig",
    join(stateDirectory, "kubeconfig"),
    "--context",
    `k3d-${cluster}`,
  ];
  await verifyDevelopmentAgentSandbox(kubectl, environment, result.stdout, state);
  await verifyManagedDevelopmentInstallation(kubectl, environment, stateDirectory, "oce-system");
  const { stdout: helmList } = await execute(
    "helm",
    [
      "list",
      "--kubeconfig",
      join(stateDirectory, "kubeconfig"),
      "--kube-context",
      `k3d-${cluster}`,
      "--namespace",
      "oce-system",
      "--output",
      "json",
    ],
    { cwd: repository, env: environment, maxBuffer: 4 * 1024 * 1024 },
  );
  const stockChartVersion = "0.1.11";
  const chartMetadataError = `Unexpected chart package or metadata for openshell-gateway. Check for openshell-${stockChartVersion}.`;
  let releases;
  try {
    releases = JSON.parse(helmList);
  } catch {
    assert.fail(chartMetadataError);
  }
  assert.ok(Array.isArray(releases), chartMetadataError);
  const release = releases.find((entry) => entry?.name === "openshell-gateway");
  if (!release) {
    assert.ok(
      releases.every((entry) => typeof entry?.name === "string" && entry.name !== ""),
      chartMetadataError,
    );
    assert.fail(
      "The openshell-gateway Helm release is missing. Check the default profile install in oce-system.",
    );
  }
  // Only a bounded numeric stock version can enter the failure message.
  const version =
    typeof release.chart === "string"
      ? /^openshell-((?:0|[1-9]\d{0,3})(?:\.(?:0|[1-9]\d{0,3})){2})$/u.exec(release.chart)?.[1]
      : undefined;
  assert.ok(version, chartMetadataError);
  assert.ok(
    version === stockChartVersion,
    `Stock OpenShell chart version ${version} does not match ${stockChartVersion}. Compare the release with the expected chart pin.`,
  );
  const namespaceList = JSON.parse(
    (
      await execute(
        "kubectl",
        [...kubectl, "get", "namespaces", "--selector", "openclaw.dev/namespace", "-o", "json"],
        {
          cwd: repository,
          env: environment,
          maxBuffer: 4 * 1024 * 1024,
        },
      )
    ).stdout,
  );
  assert.equal(namespaceList.items.length, 1);
  const namespace = namespaceList.items[0].metadata.name;
  const listResourceIds = async (resource) => {
    const items = JSON.parse(
      (
        await execute(
          occ,
          [
            "--namespace",
            namespaceList.items[0].metadata.labels["openclaw.dev/namespace"],
            resource,
            "list",
            "--output",
            "json",
          ],
          {
            cwd: repository,
            env: {
              ...environment,
              OCC_URL: `http://127.0.0.1:${apiPort}`,
              OCC_SERVICE_KEY_FILE: state.keyPath,
            },
          },
        )
      ).stdout,
    );
    assert.ok(Array.isArray(items));
    return items.map((item) => item.id).sort();
  };
  const inventory = () => Promise.all(["agent", "credential-source"].map(listResourceIds));
  return {
    root,
    stateDirectory,
    suffix,
    cluster,
    apiPort,
    browserPort,
    environment,
    state,
    kubectl,
    namespaceList,
    namespace,
    inventory,
  };
}

// Both focused invocations prepare their own backup. In the complete file,
// share the same immutable archive and verifier on the installation we own.
let backupFixture;
function gatewayBackup() {
  backupFixture ??= prepareGatewayBackup();
  return backupFixture;
}

async function prepareGatewayBackup() {
  const { root, environment, state, namespaceList } = await kubernetesProfile();
  const verifierPath = await gatewayVerifierPath(root, environment, state);
  // The operator's verifier must see only disposable state, not the credentials
  // used by the subsequent browser and model workflow.
  const home = await mkdtemp(join(root, "backup-source-"));
  const source = {
    cwd: home,
    env: { PATH: verifierPath, HOME: home, OPENCLAW_HOME: home },
  };
  const archive = join(root, "private-source.tar.gz");
  await execute("openclaw", ["setup", "--baseline"], source);
  // Use the standalone CLI to persist a non-default preference and a private
  // environment value that must not become an Agent setting or report field.
  const privateMarker = randomUUID();
  await execute("openclaw", ["config", "set", "agents.defaults.verboseDefault", "full"], source);
  await execute("openclaw", ["config", "set", "gateway.bind", "loopback"], source);
  await execute("openclaw", ["config", "set", "env.vars.IMPORT_MARKER", privateMarker], source);
  await execute("openclaw", ["backup", "create", "--verify", "--output", archive], source);
  const verified = await execute("openclaw", ["backup", "verify", archive, "--json"], source);
  const namespaceId = namespaceList.items[0].metadata.labels["openclaw.dev/namespace"];
  return { verifierPath, source, archive, privateMarker, verified, namespaceId };
}

async function versionProbeContext() {
  const { verifierPath, archive, namespaceId, verified } = await gatewayBackup();
  const { root, state, apiPort, inventory } = await kubernetesProfile();
  const direct = "http://127.0.0.1:" + apiPort;
  const versionProfile = await kubernetesProfile();
  // Read the installed package copied from the selected immutable runtime, not the manifest.
  const targetPackage = JSON.parse(
    await readFile(join(verifierPath.split(":")[0], "package/package.json"), "utf8"),
  );
  assert.equal(targetPackage.name, "openclaw");
  const versionOptions = {
    occ,
    root,
    archive,
    namespaceId,
    url: direct,
    keyPath: state.keyPath,
    verifierPath,
    sourceVersion: JSON.parse(verified.stdout).runtimeVersion,
    targetVersion: targetPackage.version,
    inventory,
    assertCleanup: async () => {
      const jobs = JSON.parse(
        (
          await execute(
            "kubectl",
            [
              ...versionProfile.kubectl,
              "get",
              "jobs,pods",
              "--all-namespaces",
              "--selector",
              "openclaw.dev/version-check",
              "-o",
              "json",
            ],
            { env: versionProfile.environment },
          )
        ).stdout,
      );
      assert.deepEqual(jobs.items, []);
    },
  };
  return { versionOptions, versionProfile };
}

test(
  "a released Gateway inspection yields the single worker to an unrelated Agent stop",
  { skip: selected ? false : "Requires the disposable OpenShell k3d workflow.", timeout: 1200000 },
  async () => {
    const { versionOptions, versionProfile } = await versionProbeContext();
    await withImportScratch(versionOptions.root, (relativeTmpdir) =>
      verifyGatewayVersionStopProgress({
        ...versionOptions,
        relativeTmpdir,
        kubectl: versionProfile.kubectl,
        environment: versionProfile.environment,
        tenantNamespace: versionProfile.namespace,
        platformNamespace: versionProfile.state.platformNamespace,
      }),
    );
  },
);

// Positive qualification remains a separate obligation. A commissioning
// refusal is not a passing match, mismatch, busy or isolation assertion.
test(
  "commissioned Gateway inspection verifies the package and preserves refusal controls",
  { skip: selected ? false : "Requires the disposable OpenShell k3d workflow.", timeout: 1200000 },
  async () => {
    const { versionOptions, versionProfile } = await versionProbeContext();
    await withImportScratch(versionOptions.root, (relativeTmpdir) =>
      verifyGatewayTargetVersion({ ...versionOptions, relativeTmpdir }),
    );
    await withImportScratch(versionOptions.root, (relativeTmpdir) =>
      verifyGatewayVersionRefusals({
        relativeTmpdir,
        ...versionOptions,
        kubectl: versionProfile.kubectl,
        environment: versionProfile.environment,
        tenantNamespace: versionProfile.namespace,
        platformNamespace: versionProfile.state.platformNamespace,
      }),
    );
  },
);

test(
  "Gateway import checks full and config-only backups without creating resources",
  {
    skip: selected
      ? false
      : "Set OCC_TEST_DEV_UP_OPENSHELL_REAL=1 to run the real development profile.",
    timeout: 1_200_000,
  },
  async () => {
    const { root, state, apiPort, inventory } = await kubernetesProfile();
    const resourcesBefore = await inventory();
    const { verifierPath, source, archive, privateMarker, verified, namespaceId } =
      await gatewayBackup();
    const importBackup = (url, ...args) =>
      withImportScratch(root, (TMPDIR) =>
        execute(occ, ["agent", "import", ...args, "-o", "json"], {
          cwd: root,
          env: {
            PATH: verifierPath,
            TMPDIR,
            OCC_NAMESPACE: namespaceId,
            OCC_URL: url,
            OCC_SERVICE_KEY_FILE: state.keyPath,
          },
        }),
      );
    const direct = `http://127.0.0.1:${apiPort}`;
    const check = (file) => importBackup(direct, "--check", "--archive", file);
    const report = await check(archive);
    assert.deepEqual(JSON.parse(report.stdout), {
      namespaceId,
      archiveVerified: true,
      backupRuntimeVersion: JSON.parse(verified.stdout).runtimeVersion,
      dedicatedOpenClaw: true,
      versionMatch: "unchecked",
      imported: false,
    });
    assert.equal(report.stderr, "");
    const { versionOptions, versionProfile } = await versionProbeContext();
    await withImportScratch(root, (relativeTmpdir) =>
      verifyUncommissionedGatewayVersion({
        ...versionOptions,
        relativeTmpdir,
        kubectl: versionProfile.kubectl,
        environment: versionProfile.environment,
        tenantNamespace: versionProfile.namespace,
        platformNamespace: versionProfile.state.platformNamespace,
      }),
    );
    await verifyGatewayWorkspace({ root, verifierPath, inventory });
    const preview = (url, file, ...extra) =>
      importBackup(
        url,
        "--preview-settings",
        "--archive",
        file,
        "--name",
        "migration-preview",
        "--model",
        "openai/gpt-5.1",
        ...extra,
      );
    const result = await observeGatewayDraft(apiPort, namespaceId, privateMarker, "full", (url) =>
      preview(url, archive),
    );
    assert.equal(result.stderr, "");
    assert.ok(!result.stdout.includes(privateMarker) && !result.stdout.includes("IMPORT_MARKER"));
    const draft = JSON.parse(result.stdout);
    assert.equal(draft.draftValidated, true);
    assert.equal(draft.imported, false);
    assert.equal(draft.sourceAccessChecked, false);
    const decisions = new Map(draft.settings.map(({ path, disposition }) => [path, disposition]));
    assert.equal(decisions.get("agents.defaults.verboseDefault"), "kept");
    assert.equal(decisions.get("gateway.bind"), "replaced");
    assert.equal(decisions.get("env"), "omitted");
    const sourceConfig = JSON.parse(
      (await execute("openclaw", ["config", "file", "--json"], source)).stdout,
    ).path;
    const includeOptions = {
      root,
      home: source.cwd,
      marker: privateMarker,
      sourceConfig,
      stock: (config, ...args) =>
        execute("openclaw", args, {
          ...source,
          env: { ...source.env, OPENCLAW_CONFIG_PATH: config },
        }),
      review: (file) =>
        withImportScratch(source.cwd, (TMPDIR) =>
          execute(occ, ["agent", "import", "--review-workspace", "--archive", file, "-o", "json"], {
            cwd: source.cwd,
            env: { PATH: verifierPath, HOME: source.cwd, TMPDIR },
          }),
        ),
      preview: (file) => preview(direct, file),
      observe: (file) =>
        observeGatewayDraft(
          apiPort,
          namespaceId,
          privateMarker,
          "full",
          (url) => preview(url, file),
          "high",
        ),
    };
    await verifyArchivedIncludes(includeOptions);
    await verifyWorkspaceCoveredIncludes(includeOptions);
    await verifyAgentCoveredIncludes(includeOptions);
    await verifySharedAndLegacyIncludes({
      ...includeOptions,
      refuseLegacy: (file) =>
        observeGatewayDraft(
          apiPort,
          namespaceId,
          privateMarker,
          undefined,
          (url) =>
            assert.rejects(preview(url, file), (err) => {
              assert.ok(
                err.code === 1 &&
                  err.stdout === "" &&
                  err.stderr.includes("agents.entries instead of legacy agents.list") &&
                  err.stderr.includes("normalize a copy") &&
                  err.stderr.includes("new full verified backup") &&
                  !err.stderr.includes(file) &&
                  !err.stderr.includes(privateMarker),
                "expected bounded legacy-roster remedy",
              );
              return true;
            }),
          undefined,
          true,
        ),
    });
    // A well-formed but absent Source must reach OCC. A local-only projection
    // cannot establish the caller's right to use it in this Namespace.
    await assert.rejects(preview(direct, archive, "--source-id", `cs_${randomUUID()}`), (error) => {
      assert.equal(error.stdout, "");
      assert.match(error.stderr, /not authorized|FORBIDDEN|requires a ready TokenService Source/u);
      assert.ok(!error.stderr.includes(privateMarker));
      return true;
    });
    // A fallback-only override does not replace the inherited primary.
    // Verbosity is independent and must come from main in this archive.
    // Verify the standalone settings without a provider lookup. Read them
    // back with the stock CLI before using the same config for the backup.
    const config = join(await mkdtemp(join(root, "authored-")), "openclaw.json");
    const defaultModel = "openai/gpt-5.1";
    const mainModel = { fallbacks: ["openai/gpt-5.2"] };
    // A main workspace overrides the default. Neither private path nor the
    // state directory can enter the report or the draft observed above.
    const defaultWorkspace = await mkdtemp(join(source.cwd, privateMarker + "-default-"));
    const workspace = await mkdtemp(join(source.cwd, privateMarker + "-main-"));
    const agentDir = await mkdtemp(join(source.cwd, privateMarker + "-state-"));
    await writeFile(
      config,
      JSON.stringify({
        agents: {
          defaults: {
            verboseDefault: "full",
            model: defaultModel,
            workspace: defaultWorkspace,
            models: { [defaultModel]: { agentRuntime: { id: "codex" } } },
          },
          entries: { main: { verboseDefault: "off", model: mainModel, workspace, agentDir } },
        },
        gateway: { mode: "local", bind: "loopback" },
        env: { vars: { IMPORT_MARKER: privateMarker } },
      }),
      { mode: 0o600, flag: "wx" },
    );
    const authored = (...args) =>
      execute("openclaw", args, {
        ...source,
        env: { ...source.env, OPENCLAW_CONFIG_PATH: config },
      });
    assert.equal(JSON.parse((await authored("config", "file", "--json")).stdout).path, config);
    await authored("config", "validate");
    const setting = async (name) =>
      JSON.parse((await authored("config", "get", name, "--json")).stdout);
    assert.equal(await setting("agents.defaults.verboseDefault"), "full");
    assert.equal(await setting("agents.defaults.model"), defaultModel);
    assert.equal((await setting("agents.defaults.models"))[defaultModel].agentRuntime.id, "codex");
    assert.equal(await setting("agents.entries.main.verboseDefault"), "off");
    assert.deepEqual(await setting("agents.entries.main.model"), mainModel);
    assert.ok((await setting("agents.defaults.workspace")) === defaultWorkspace);
    assert.ok((await setting("agents.entries.main.workspace")) === workspace);
    assert.ok((await setting("agents.entries.main.agentDir")) === agentDir);
    const overridden = join(root, "main-preferences.tar.gz");
    await authored("backup", "create", "--verify", "--output", overridden);
    const changed = await observeGatewayDraft(apiPort, namespaceId, privateMarker, "off", (url) =>
      preview(url, overridden),
    );
    assert.ok(!changed.stdout.includes(privateMarker) && changed.stderr === "");
    const effective = new Map(
      JSON.parse(changed.stdout).settings.map(({ path, disposition }) => [path, disposition]),
    );
    // Keeping a model ID does not preserve its source Harness.
    assert.equal(effective.get("agents.defaults.model"), "kept");
    assert.equal(effective.get("agents.defaults.models.*.agentRuntime.id"), "replaced");
    assert.equal(effective.has("agents.entries.main.models.*.agentRuntime.id"), false);
    assert.equal(effective.get("agents.entries.main.model.fallbacks"), "omitted");
    assert.equal(effective.get("agents.defaults.verboseDefault"), "replaced");
    assert.equal(effective.get("agents.entries.main.verboseDefault"), "kept");
    assert.equal(effective.get("agents.defaults.workspace"), "replaced");
    assert.equal(effective.get("agents.entries.main.workspace"), "replaced");
    assert.equal(effective.get("agents.entries.main.agentDir"), "replaced");

    const settingsConfig = JSON.parse(await readFile(config, "utf8"));
    const captureSettings = async (name) => {
      await writeFile(config, JSON.stringify(settingsConfig), { mode: 0o600 });
      await authored("config", "validate");
      const file = join(root, name + ".tar.gz");
      await authored("backup", "create", "--verify", "--output", file);
      return file;
    };
    // A main-only policy must not point the operator at an absent defaults policy.
    settingsConfig.agents.entries.main.models = settingsConfig.agents.defaults.models;
    delete settingsConfig.agents.defaults.models;
    const mainRouting = await captureSettings("main-routing");
    assert.equal(
      (await setting("agents.entries.main.models"))[defaultModel].agentRuntime.id,
      "codex",
    );
    const routed = await observeGatewayDraft(apiPort, namespaceId, privateMarker, "off", (url) =>
      preview(url, mainRouting),
    );
    assert.ok(!routed.stdout.includes(privateMarker) && !routed.stdout.includes("codex"));
    assert.equal(routed.stderr, "");
    const routes = new Map(
      JSON.parse(routed.stdout).settings.map(({ path, disposition }) => [path, disposition]),
    );
    assert.equal(routes.get("agents.defaults.model"), "kept");
    assert.equal(routes.get("agents.entries.main.models.*.agentRuntime.id"), "replaced");
    assert.equal(routes.has("agents.defaults.models.*.agentRuntime.id"), false);
    delete settingsConfig.agents.entries.main.models;

    // The source can resolve an alias to the chosen model. The preview
    // cannot make that comparison without the source catalog and plugins.
    settingsConfig.agents.defaults.model = "fast";
    settingsConfig.agents.defaults.models = { [defaultModel]: { alias: "fast" } };
    const aliasBackup = await captureSettings("alias");
    const alias = await observeGatewayDraft(apiPort, namespaceId, privateMarker, "off", (url) =>
      preview(url, aliasBackup),
    );
    assert.equal(
      JSON.parse(alias.stdout).settings.find((s) => s.path === "agents.defaults.model")
        ?.disposition,
      "unresolved",
    );
    assert.ok(!alias.stdout.includes(privateMarker) && alias.stderr === "");
    // An alias alone does not configure a per-model Harness policy.
    assert.deepEqual(
      JSON.parse(alias.stdout)
        .settings.filter((s) => s.path.endsWith("agentRuntime.id"))
        .map((s) => s.path),
      ["agentRuntime.id"],
    );

    // A native draft must not claim to preserve the ACP primary.
    settingsConfig.agents.defaults.model = defaultModel;
    delete settingsConfig.agents.defaults.models;
    settingsConfig.agents.entries.main.runtime = { type: "acp" };
    settingsConfig.agents.entries.main.model = "openai/gpt-5.2";
    const acp = await captureSettings("acp");
    await assert.rejects(preview(direct, acp), (error) => {
      assert.equal(error.stdout, "");
      assert.match(error.stderr, /ACP main Agent.*native OpenClaw/u);
      assert.ok(!error.stderr.includes(privateMarker));
      return true;
    });
    // A verified config-only archive has an empty SQLite inventory. It cannot
    // supply the Gateway state needed for migration.
    const settings = join(root, "private-config-only.tar.gz");
    await execute(
      "openclaw",
      ["backup", "create", "--only-config", "--verify", "--output", settings],
      source,
    );
    await assert.rejects(check(settings), (error) => {
      assert.match(error.stderr, /full OpenClaw backup/u);
      assert.doesNotMatch(error.stderr, /private-config-only/u);
      assert.equal(error.stdout, "");
      return true;
    });
    // Truncation must reach the real verifier, not disclose its archive path or
    // leave a partial import behind.
    const damaged = join(root, "damaged-private-source.tar.gz");
    await writeFile(damaged, (await readFile(archive)).subarray(0, 32));
    await assert.rejects(check(damaged), (error) => {
      assert.match(error.stderr, /OpenClaw could not verify the backup/u);
      assert.doesNotMatch(error.stderr, /damaged-private-source/u);
      assert.equal(error.stdout, "");
      return true;
    });
    assert.deepEqual(await inventory(), resourcesBefore);
  },
);

test(
  "Gateway Source enrollment checks access, consent and replay",
  {
    skip: selected
      ? false
      : "Set OCC_TEST_DEV_UP_OPENSHELL_REAL=1 to run the real development profile.",
    timeout: 1_200_000,
  },
  async () => {
    const { root, state, apiPort } = await kubernetesProfile();
    const { verifierPath, archive, namespaceId } = await gatewayBackup();
    await withImportScratch(root, (relativeTmpdir) =>
      verifyGatewayImportSource({
        relativeTmpdir,
        occ,
        root,
        archive,
        namespaceId,
        url: `http://127.0.0.1:${apiPort}`,
        keyPath: state.keyPath,
        verifierPath,
      }),
    );
  },
);

test(
  "dev-up installs the pinned OpenShell profile in its owned k3d cluster",
  {
    skip: selected
      ? false
      : "Set OCC_TEST_DEV_UP_OPENSHELL_REAL=1 to run the real development profile.",
    timeout: 1_200_000,
  },
  async (t) => {
    const {
      root,
      stateDirectory,
      suffix,
      cluster,
      apiPort,
      browserPort,
      environment,
      state,
      kubectl,
      namespaceList,
      namespace,
      inventory,
    } = await kubernetesProfile();
    // The controller can disappear after Local Setup has reported success. Exercise
    // first-agent's real preflight before any credential or Agent write, then restore
    // only this test-owned Deployment and continue the normal managed workflow.
    const resourcesBefore = await inventory();
    const controllerArgs = ["-n", "agent-sandbox-system", "deployment/agent-sandbox-controller"];
    const controller = JSON.parse(
      (
        await execute("kubectl", [...kubectl, "get", ...controllerArgs, "-o", "json"], {
          env: environment,
        })
      ).stdout,
    );
    const original = controller.spec.template.spec.containers[0];
    const patchController = async (container) =>
      execute(
        "kubectl",
        [
          ...kubectl,
          "patch",
          ...controllerArgs,
          "--type=strategic",
          "-p",
          JSON.stringify({ spec: { template: { spec: { containers: [container] } } } }),
        ],
        { env: environment, timeout: 30_000 },
      );
    const scaleController = (replicas) =>
      execute("kubectl", [...kubectl, "scale", ...controllerArgs, `--replicas=${replicas}`], {
        env: environment,
        timeout: 30_000,
      });
    try {
      // Remove the old ready Pod first: a normal rolling update can retain it
      // while the replacement fails, which would not reproduce a controller outage.
      await scaleController(0);
      await execute(
        "kubectl",
        [
          ...kubectl,
          "wait",
          "--for=delete",
          "pod",
          "-n",
          "agent-sandbox-system",
          "-l",
          "app=agent-sandbox-controller",
          "--timeout=30s",
        ],
        { env: environment, timeout: 35_000 },
      );
      await patchController({
        name: original.name,
        image: `registry.invalid/missing-controller:${suffix}`,
        imagePullPolicy: "Never",
      });
      await scaleController(controller.spec.replicas);
      const deadline = Date.now() + 30_000;
      let imageUnavailable = false;
      while (Date.now() < deadline && !imageUnavailable) {
        const pods = JSON.parse(
          (
            await execute(
              "kubectl",
              [
                ...kubectl,
                "--request-timeout=3s",
                "get",
                "pods",
                "-n",
                "agent-sandbox-system",
                "-l",
                "app=agent-sandbox-controller",
                "-o",
                "json",
              ],
              {
                env: environment,
                timeout: Math.min(5000, Math.max(1, deadline - Date.now())),
                maxBuffer: 1024 * 1024,
              },
            )
          ).stdout,
        );
        imageUnavailable = pods.items.some((pod) =>
          pod.status.containerStatuses?.some(
            (container) => container.state?.waiting?.reason === "ErrImageNeverPull",
          ),
        );
        if (!imageUnavailable) {
          await delay(250);
        }
      }
      assert.ok(imageUnavailable, "The test controller must hit a real image availability failure");
      // This refusal must reach readiness even when the hosted lane has both
      // credential families. Keep credentials for the later owner-session proof.
      const refusalEnvironment = { ...environment };
      for (const key of [
        "OPENAI_API_KEY",
        "OPENAI_API_KEY_FILE",
        "CODEX_ACCESS_TOKEN",
        "CODEX_ACCESS_TOKEN_FILE",
      ]) {
        delete refusalEnvironment[key];
      }
      await assert.rejects(
        execute(
          process.execPath,
          [
            join(repository, "scripts", "first-agent.ts"),
            `dependency-${suffix}`,
            "--harness",
            "codex",
          ],
          { cwd: repository, env: refusalEnvironment, timeout: 45_000, maxBuffer: 256 * 1024 },
        ),
        (error) => {
          assert.match(error.stderr, /Agent Sandbox controller readiness could not be verified/);
          assert.match(error.stderr, /ErrImageNeverPull/);
          assert.doesNotMatch(
            error.stderr,
            /Saving the model credential|Registering the model credential/,
          );
          return true;
        },
      );
      assert.deepEqual(
        await inventory(),
        resourcesBefore,
        "Dependency refusal must not create an Agent or Credential Source",
      );
    } finally {
      await patchController({
        name: original.name,
        image: original.image,
        imagePullPolicy: original.imagePullPolicy,
      });
      await scaleController(controller.spec.replicas);
      await execute(
        "kubectl",
        [...kubectl, "rollout", "status", ...controllerArgs, "--timeout=120s"],
        { env: environment, timeout: 125_000 },
      );
    }
    const checked = await execute(occ, ["dev", "check"], {
      cwd: repository,
      env: environment,
      timeout: 45_000,
    });
    assert.match(checked.stdout, /Agent Sandbox controller is ready/);

    const harnessNamespace = `openshell-openshell-gateway-${namespace}`;
    const service = JSON.parse(
      (
        await execute(
          "kubectl",
          [
            ...kubectl,
            "get",
            "service",
            "openshell-gateway",
            "--namespace",
            "oce-system",
            "-o",
            "json",
          ],
          {
            cwd: repository,
            env: environment,
            maxBuffer: 4 * 1024 * 1024,
          },
        )
      ).stdout,
    );
    assert.equal(service.spec.type, "ClusterIP");
    let controllerImage;
    for (const [component, selector] of [
      ["PostgreSQL", "app=postgres"],
      ["OCE API", "app.kubernetes.io/component=api"],
      ["OCE worker", "app.kubernetes.io/component=worker"],
    ]) {
      const pods = JSON.parse(
        (
          await execute(
            "kubectl",
            [
              ...kubectl,
              "get",
              "pods",
              "--namespace",
              "oce-system",
              "--selector",
              selector,
              "--output",
              "json",
            ],
            { cwd: repository, env: environment, maxBuffer: 4 * 1024 * 1024 },
          )
        ).stdout,
      );
      assert.equal(pods.items.length, 1, `${component} must have one Pod`);
      assert.equal(pods.items[0].status.phase, "Running", `${component} Pod must be running`);
      assert.ok(
        pods.items[0].status.containerStatuses?.every(({ ready }) => ready),
        `${component} containers must be ready`,
      );
      if (component === "OCE API") {
        controllerImage = pods.items[0].spec.containers[0].image;
      }
    }
    assert.equal(typeof controllerImage, "string");

    // TLS authentication supplements NetworkPolicy: arbitrary tenant Pods still
    // cannot connect, while supervisors retain their callback network path.
    assert.equal(
      await runGatewayProbe({
        directory: root,
        kubectl,
        environment,
        namespace,
        name: `gateway-denied-${suffix}`,
        image: controllerImage,
        gatewayIP: service.spec.clusterIP,
        labels: { "app.kubernetes.io/name": "untrusted-gateway-probe" },
      }),
      "Failed",
      "an ordinary tenant Pod must not reach the Gateway",
    );
    // A supervisor in the wrong Namespace must not inherit callback access.
    assert.equal(
      await runGatewayProbe({
        directory: root,
        kubectl,
        environment,
        namespace,
        name: `gateway-wrong-namespace-${suffix}`,
        image: controllerImage,
        gatewayIP: service.spec.clusterIP,
        labels: {
          "openshell.ai/managed-by": "openshell",
          "openshell.ai/boundary-role": "supervisor",
        },
      }),
      "Failed",
    );
    const classes = await execute("kubectl", [...kubectl, "get", "runtimeclass", "-o", "json"], {
      cwd: repository,
      env: environment,
    });
    const invalidRuntimeClassList = "expected a complete RuntimeClass list";
    let runtimeClassList;
    try {
      runtimeClassList = JSON.parse(classes.stdout);
    } catch {
      assert.fail(invalidRuntimeClassList);
    }
    assert.ok(
      Array.isArray(runtimeClassList?.items) && !runtimeClassList.metadata?.continue,
      invalidRuntimeClassList,
    );
    // OpenShell must provision no RuntimeClasses. K3s v1.36.4-k3s1 ships these
    // definitions through its runtimes AddOn, regardless of handler availability.
    const remainingStockNames = new Set([
      "crun",
      "lunatic",
      "nvidia",
      "nvidia-experimental",
      "slight",
      "spin",
      "wasmedge",
      "wasmer",
      "wasmtime",
      "wws",
    ]);
    for (const runtimeClass of runtimeClassList.items) {
      const name = runtimeClass?.metadata?.name;
      const annotations = runtimeClass?.metadata?.annotations;
      assert.ok(
        remainingStockNames.delete(name) &&
          runtimeClass.handler === name &&
          runtimeClass.overhead === undefined &&
          runtimeClass.scheduling === undefined &&
          annotations?.["objectset.rio.cattle.io/owner-name"] === "runtimes" &&
          annotations["objectset.rio.cattle.io/owner-namespace"] === "kube-system" &&
          annotations["objectset.rio.cattle.io/owner-gvk"] === "k3s.cattle.io/v1, Kind=Addon",
        "expected only stock K3s RuntimeClasses from the runtimes AddOn",
      );
    }
    await execute("kubectl", [...kubectl, "get", "crd", "sandboxes.agents.x-k8s.io"], {
      cwd: repository,
      env: environment,
    });
    // Check the installed worker's effective authorization, not the names of its bindings.
    const worker = "system:serviceaccount:oce-system:openclaw-enterprise-worker";
    const canI = (verb, resource, target) =>
      execute(
        "kubectl",
        [...kubectl, "--as", worker, "-n", target, "auth", "can-i", verb, resource],
        {
          cwd: repository,
          env: environment,
        },
      );
    assert.equal((await canI("get", "pods", namespace)).stdout.trim(), "yes");
    for (const [verb, resource] of [
      ["get", "pods"],
      ["get", "secrets"],
      ["create", "pods"],
    ]) {
      await assert.rejects(canI(verb, resource, harnessNamespace), (error) => {
        assert.equal(error.stdout.trim(), "no");
        return true;
      });
    }

    // The namespace is not ready until the Sandbox Driver has created and
    // adopted its corresponding Gateway Workspace through the real gRPC API.
    const { port: gatewayPort } = await forwardGateway(t, kubectl, environment, "oce-system");
    const options = await localOpenShellGatewayOptions(
      t,
      kubectl,
      environment,
      "oce-system",
      gatewayPort,
    );
    const gateway = new GrpcOpenShellGatewayClient(options);
    t.after(() => gateway.close());
    const workspace = await gateway.getWorkspace(namespace, AbortSignal.timeout(10_000));
    assert.equal(workspace?.name, namespace);
    // The same live endpoint trusts its CA but rejects a caller without a client
    // identity. The successful call above rules out readiness/network failures.
    const anonymous = new GrpcOpenShellGatewayClient({
      endpoint: options.endpoint,
      rootCertificatePath: options.rootCertificatePath,
      auth: { mode: "unauthenticated" },
    });
    try {
      // Identity refusals keep grpc-js's raw UNAUTHENTICATED status code.
      await assert.rejects(anonymous.getWorkspace(namespace, AbortSignal.timeout(10_000)), {
        code: 16,
      });
    } finally {
      anonymous.close();
    }
    assert.ok(!state.protectedEgress, "default startup must not select static inference");
    const gatewayConfig = JSON.parse(
      (
        await execute(
          "kubectl",
          [
            ...kubectl,
            "get",
            "configmap",
            "openshell-gateway-config",
            "-n",
            "oce-system",
            "-o",
            "json",
          ],
          { env: environment },
        )
      ).stdout,
    );
    assert.ok(!gatewayConfig.data["gateway.toml"].includes("oce-authority"));
    // Inspecting node WSS moves the upstream TLS handshake into OpenShell's
    // supervisor. Its public destination trust must survive the normal installer.
    assert.match(
      gatewayConfig.data["gateway.toml"],
      /additional_ca_bundle\s*=\s*"\/etc\/openshell-tls\/additional-ca-source\/ca\.crt"/,
    );
    const destinationCA = JSON.parse(
      await readFile(join(stateDirectory, "openshell-destination-ca.json"), "utf8"),
    );
    const installedCA = JSON.parse(
      (
        await execute(
          "kubectl",
          [
            ...kubectl,
            "get",
            "configmap",
            destinationCA.metadata.name,
            "-n",
            "oce-system",
            "-o",
            "json",
          ],
          { env: environment },
        )
      ).stdout,
    );
    const rootCA = (
      await execute(
        "kubectl",
        [
          ...kubectl,
          "get",
          "secret",
          "occ-private-gateway-ca",
          "-n",
          "oce-system",
          "-o",
          "jsonpath={.data.ca\\.crt}",
        ],
        { env: environment },
      )
    ).stdout;
    assert.equal(installedCA.immutable, true);
    assert.deepEqual(Object.keys(installedCA.data), ["ca.crt"]);
    assert.equal(installedCA.data["ca.crt"], Buffer.from(rootCA, "base64").toString("utf8"));
    assert.equal(workspace?.labels["app.kubernetes.io/managed-by"], "openclaw-enterprise");
    assert.equal(
      workspace?.labels["openclaw.dev/namespace-id"],
      namespaceList.items[0].metadata.annotations["openclaw.dev/namespace-id"],
    );

    // The Kubernetes-only worker has workload grants only in the initial tenant.
    const occEnvironment = {
      ...environment,
      OCC_URL: `http://127.0.0.1:${apiPort}`,
      OCC_SERVICE_KEY_FILE: join(stateDirectory, "initial-admin-service-key.json"),
    };

    const namespaces = await execute(occ, ["namespace", "list", "--output", "json"], {
      cwd: repository,
      env: occEnvironment,
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.ok(
      JSON.parse(namespaces.stdout).some(
        ({ name, status }) => name === "default" && status === "ready",
      ),
      "the regular OCC workflow must observe the bootstrap Namespace as ready",
    );

    // Registration gives OCC TokenService custody. Delivery to OpenShell starts at deployment.
    const cli = async (...args) =>
      JSON.parse(
        (
          await execute(occ, [...args, "--output", "json"], {
            cwd: repository,
            env: {
              ...occEnvironment,
              OCC_NAMESPACE: workspace.labels["openclaw.dev/namespace-id"],
            },
            maxBuffer: 4 * 1024 * 1024,
          })
        ).stdout,
      );
    const syntheticKey = `sk-oce-dev-up-${randomUUID()}`;
    const sourceFile = join(root, "credential-source.json");
    await writeFile(
      sourceFile,
      JSON.stringify({
        name: `openai-${suffix}`,
        type: "static",
        config: { provider_preset: "openai" },
        secret: syntheticKey,
      }),
      { mode: 0o600 },
    );
    const source = await cli("credential-source", "create", "--file", sourceFile);
    await rm(sourceFile);
    assert.match(source.id, /^cs_/);
    assert.equal(source.type, "static");
    assert.equal(source.state, "ready");
    assert.equal(source.config.provider_preset, "openai");
    assert.equal(JSON.stringify(source).includes(syntheticKey), false);
    const observed = await cli("credential-source", "get", source.id);
    assert.equal(observed.state, "ready");
    assert.equal(observed.id, source.id);
    assert.equal(JSON.stringify(observed).includes(syntheticKey), false);
    assert.deepEqual(
      (await cli("credential-source", "list")).map(({ id }) => id),
      [source.id],
    );
    // An unbound Source stays in TokenService. No Provider delivery copy should exist.
    const providers = await gateway.listProviders(namespace, AbortSignal.timeout(10_000));
    assert.equal(
      providers.some(
        (provider) => provider.labels["openclaw.dev/credential-source-id"] === source.id,
      ),
      false,
    );

    // Agents need exact operate on a source before deployment, so Namespace IAM must accept
    // credential_source Roles through the same CLI and API path an operator uses.
    const roleFile = join(root, "credential-source-role.json");
    await writeFile(
      roleFile,
      JSON.stringify({
        name: "Use a credential source",
        permissions: [{ action: "operate", resourceKind: "credential_source" }],
      }),
    );
    const role = await cli("iam", "role", "create", "--file", roleFile);
    assert.deepEqual(role.permissions, [{ action: "operate", resourceKind: "credential_source" }]);
    await cli("iam", "role", "delete", role.id);

    // The unbound Source can be retired immediately through its owner.
    await cli("credential-source", "delete", source.id);
    assert.deepEqual(await cli("credential-source", "list"), []);
    await verifyOpenShellOwnerSession({
      t,
      cluster,
      browserPort,
      stateDirectory,
      namespaceId: JSON.parse(namespaces.stdout).find(({ name }) => name === "default").id,
      kubectl,
      environment,
    });
    // OpenShell creates its physical namespace on first Sandbox use. Verify
    // callback access now, after the regular Agent workflow exercised it.
    assert.equal(
      await runGatewayProbe({
        directory: root,
        kubectl,
        environment,
        namespace: harnessNamespace,
        name: `gateway-allowed-${suffix}`,
        image: controllerImage,
        gatewayIP: service.spec.clusterIP,
        labels: {
          "openshell.ai/managed-by": "openshell",
          "openshell.ai/boundary-role": "supervisor",
        },
      }),
      "Succeeded",
    );
  },
);

test(
  "dev-up runs OCC in Compose with OpenShell and Kubernetes Compute in k3d",
  {
    skip: composeSelected
      ? false
      : "Set OCC_TEST_DEV_UP_OPENSHELL_COMPOSE_REAL=1 to run the Compose-backed OpenShell profile.",
    timeout: 1_200_000,
  },
  async (t) => {
    await releaseKubernetesProfile();
    assertStockOpenShellImages();
    await access(occ);
    const root = await mkdtemp(
      join(await realpath(tmpdir()), "oce-dev-up-openshell-compose-real-"),
    );
    const stateDirectory = join(root, "state");
    const suffix = randomUUID().slice(0, 8);
    const cluster = `occ-dev-os-compose-${suffix}`;
    const ports = new Set();
    while (ports.size < 4) {
      ports.add(await availablePort());
    }
    const [apiPort, kubernetesPort, browserPort, postgresPort] = [...ports];
    const environment = {
      ...process.env,
      OPENCLAW_DEV_PORT: String(apiPort),
      OCC_POSTGRES_PORT: String(postgresPort),
      OCC_DEVELOPMENT_BROWSER_PORT: String(browserPort),
      OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
      OCC_DEVELOPMENT_SANDBOX_DRIVER: "openshell",
      OCC_DEVELOPMENT_CONTROL_PLANE: "compose",
      OCC_DEVELOPMENT_CONTAINER_ENGINE: process.env.OCC_TEST_DEV_UP_CONTAINER_ENGINE ?? "docker",
      OCC_DEVELOPMENT_COMPOSE_PROJECT: cluster,
      OCC_DEVELOPMENT_STATE_DIRECTORY: stateDirectory,
      OCC_DEVELOPMENT_KUBERNETES_CLUSTER: cluster,
      OCC_DEVELOPMENT_KUBERNETES_API_PORT: String(kubernetesPort),
      OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT:
        process.env.OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT ?? "1",
      OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: "600",
    };
    delete environment.OCC_DEVELOPMENT_OPENSHELL_HELM_CHART;
    delete environment.OCC_DEVELOPMENT_OPENSHELL_AGENT_SANDBOX_MANIFEST;
    t.after(async () => {
      if (existsSync(stateDirectory)) {
        try {
          await execute(devDown, [], {
            cwd: repository,
            env: environment,
            timeout: 300_000,
            maxBuffer: 8 * 1024 * 1024,
          });
        } catch (error) {
          throw new Error(
            `Compose-backed OpenShell cleanup failed; recovery state preserved at ${stateDirectory}.`,
            { cause: error },
          );
        }
      }
      await rm(root, { recursive: true, force: true });
    });

    const startupArguments = [];
    const controllerImage = environment.OCC_TEST_DEV_UP_COMPOSE_CONTROLLER_IMAGE;
    if (controllerImage !== undefined) {
      assert.equal(environment.OCC_DEVELOPMENT_CONTAINER_ENGINE, "docker");
      const runtimeImage = environment.OCC_KUBERNETES_RUNTIME_IMAGE;
      assert.match(runtimeImage ?? "", /@sha256:[a-f0-9]{64}$/);
      const override = firstAgentComposeImages(controllerImage);
      const { stdout: revision } = await execute("git", ["rev-parse", "HEAD"], {
        cwd: repository,
        timeout: 10_000,
      });
      // Prepared images replace builds only; they must still represent this checkout.
      for (const image of [controllerImage, runtimeImage]) {
        const { stdout: imageRevision } = await execute(
          "docker",
          [
            "image",
            "inspect",
            "--format",
            '{{ index .Config.Labels "org.opencontainers.image.revision" }}',
            image,
          ],
          { env: environment, timeout: 30_000, maxBuffer: 1024 * 1024 },
        );
        assert.equal(imageRevision.trim(), revision.trim(), `Prepared image source: ${image}`);
      }
      const imageFile = join(root, "controller-images.yaml");
      await writeFile(imageFile, override, { mode: 0o600, flag: "wx" });
      startupArguments.push("--", "-f", imageFile);
      t.diagnostic(
        "Prepared controller/runtime images selected; OCE image builds are not covered.",
      );
    }

    const result = await startDevelopment(environment, startupArguments);
    assert.match(result.stdout, /Control plane: Compose/);
    assert.match(result.stdout, /Sandbox Driver: openshell/);

    // Compose retains the local cluster's admin kubeconfig. Its worker still
    // creates the managed Workspace through the OpenShell API.
    const state = JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8"));
    assert.equal(state.cluster, cluster);
    assert.equal(state.sandboxDriver, "openshell");
    assert.equal(state.deploymentMode, undefined);
    assert.equal(existsSync(join(stateDirectory, "compose.yaml")), true);
    // Routing rewrites must keep the individually mounted Installation readable
    // by the non-root control plane; the enclosing state directory stays private.
    assert.equal((await stat(stateDirectory)).mode & 0o777, 0o700);
    assert.equal((await stat(join(stateDirectory, "installation.yaml"))).mode & 0o777, 0o644);
    const installation = loadYaml(
      await readFile(join(stateDirectory, "installation.yaml"), "utf8"),
    );
    const compute = installation.drivers.compute.configuration;
    assert.deepEqual(compute.gatewayRouting, {
      gatewayName: "openclaw-enterprise-agent-gateways",
      gatewayNamespace: "oce-system",
      envoyNamespace: "envoy-gateway-system",
      hostname: `k3d-${cluster}-server-0`,
      endpointPort: compute.gatewayRouting.endpointPort,
    });
    assert.ok(Number.isInteger(compute.gatewayRouting.endpointPort));
    assert.ok(compute.gatewayRouting.endpointPort > 0);
    assert.equal(compute.network.gatewayClients, undefined);
    for (const path of ["gateway-api-key", "gateway-ca.crt"]) {
      assert.equal((await stat(join(stateDirectory, path))).mode & 0o077, 0);
    }
    const compose = loadYaml(await readFile(join(stateDirectory, "compose.yaml"), "utf8"));
    if (controllerImage !== undefined) {
      for (const name of [
        "migrate",
        "bootstrap",
        "controller",
        "worker-kubernetes",
        "browser-proxy",
      ]) {
        assert.equal(compose.services[name].image, controllerImage);
        assert.equal(compose.services[name].build, undefined);
      }
    }
    for (const serviceName of ["controller", "worker-kubernetes"]) {
      const service = compose.services[serviceName];
      assert.equal(
        service.environment.OCC_GATEWAY_API_KEY_PATH,
        "/run/openclaw-development/gateway-api-key",
      );
      assert.equal(
        service.environment.NODE_EXTRA_CA_CERTS,
        "/run/openclaw-development/gateway-ca.crt",
      );
      assert.ok(
        service.volumes.some(
          ({ source, target, read_only: readOnly }) =>
            source === join(stateDirectory, "gateway-api-key") &&
            target === "/run/openclaw-development/gateway-api-key" &&
            readOnly === true,
        ),
      );
      assert.ok(
        service.volumes.some(
          ({ source, target, read_only: readOnly }) =>
            source === join(stateDirectory, "gateway-ca.crt") &&
            target === "/run/openclaw-development/gateway-ca.crt" &&
            readOnly === true,
        ),
      );
    }
    const kubectl = [
      "--kubeconfig",
      join(stateDirectory, "kubeconfig"),
      "--context",
      `k3d-${cluster}`,
    ];
    await verifyDevelopmentAgentSandbox(kubectl, environment, result.stdout, state);
    await verifyManagedDevelopmentInstallation(
      kubectl,
      environment,
      stateDirectory,
      "openshell-system",
    );
    const { stdout: kubeconfigView } = await execute(
      "kubectl",
      [
        "--kubeconfig",
        join(stateDirectory, "container-kubeconfig"),
        "config",
        "view",
        "-o",
        "json",
      ],
      { cwd: repository, env: environment },
    );
    const containerConfig = JSON.parse(kubeconfigView);
    assert.equal(containerConfig.clusters.length, 1);
    assert.equal(
      containerConfig.clusters[0].cluster.server,
      `https://k3d-${cluster}-serverlb:6443`,
    );
    const envoySelector =
      "app.kubernetes.io/component=proxy,app.kubernetes.io/managed-by=envoy-gateway," +
      "gateway.envoyproxy.io/owning-gateway-namespace=oce-system," +
      "gateway.envoyproxy.io/owning-gateway-name=openclaw-enterprise-agent-gateways";
    // The node shares host disk usage. Default kubelet GC can delete idle local
    // images even after successful startup; their localhost digests cannot be
    // pulled back. Verify effective node policy and CRI availability together.
    const nodeConfiguration = JSON.parse(
      (
        await execute(
          "kubectl",
          [...kubectl, "get", "--raw", `/api/v1/nodes/k3d-${cluster}-server-0/proxy/configz`],
          { cwd: repository, env: environment, timeout: 30_000 },
        )
      ).stdout,
    ).kubeletconfig;
    assert.equal(nodeConfiguration.imageGCHighThresholdPercent, 100);
    assert.equal(nodeConfiguration.imageGCLowThresholdPercent, 99);
    for (const image of new Set([compute.images.agent, compute.images.gateway])) {
      const inspected = JSON.parse(
        (
          await execute(
            state.containerEngine,
            ["exec", `k3d-${cluster}-server-0`, "crictl", "inspecti", image],
            { cwd: repository, env: environment, timeout: 30_000 },
          )
        ).stdout,
      );
      assert.ok(inspected.status.id, "the exact Agent image must resolve in the node's CRI");
    }
    const envoyPods = JSON.parse(
      (
        await execute(
          "kubectl",
          [
            ...kubectl,
            "get",
            "pods",
            "--namespace",
            "envoy-gateway-system",
            "-l",
            envoySelector,
            "-o",
            "json",
          ],
          { cwd: repository, env: environment, maxBuffer: 4 * 1024 * 1024 },
        )
      ).stdout,
    );
    const envoyProxyCidrs = envoyPods.items.map(({ status }) => `${status.podIP}/32`).toSorted();
    assert.ok(envoyProxyCidrs.length > 0);
    // Only Envoy may supply trusted client-attribution headers. Trusting the whole Pod
    // CIDR would misclassify OpenShell's transparent proxy and reject node enrollment.
    assert.deepEqual(compute.network.gatewayTrustedProxyCidrs, envoyProxyCidrs);
    const routedGateway = JSON.parse(
      (
        await execute(
          "kubectl",
          [
            ...kubectl,
            "get",
            "gateway",
            "openclaw-enterprise-agent-gateways",
            "--namespace",
            "oce-system",
            "-o",
            "json",
          ],
          { cwd: repository, env: environment, maxBuffer: 4 * 1024 * 1024 },
        )
      ).stdout,
    );
    assert.equal(
      routedGateway.status.conditions.some(
        ({ type, status }) => type === "Programmed" && status === "True",
      ),
      true,
    );
    const envoyServices = JSON.parse(
      (
        await execute(
          "kubectl",
          [
            ...kubectl,
            "get",
            "services",
            "--namespace",
            "envoy-gateway-system",
            "-l",
            envoySelector,
            "-o",
            "json",
          ],
          { cwd: repository, env: environment, maxBuffer: 4 * 1024 * 1024 },
        )
      ).stdout,
    );
    const envoyService = envoyServices.items.find(({ spec }) => spec.type === "NodePort");
    assert.ok(envoyService);
    assert.equal(
      envoyService.spec.ports.find(({ port }) => port === 443)?.nodePort,
      compute.gatewayRouting.endpointPort,
    );
    const service = JSON.parse(
      (
        await execute(
          "kubectl",
          [
            ...kubectl,
            "get",
            "service",
            "openshell-gateway",
            "--namespace",
            "openshell-system",
            "-o",
            "json",
          ],
          { cwd: repository, env: environment, maxBuffer: 4 * 1024 * 1024 },
        )
      ).stdout,
    );
    assert.equal(service.spec.type, "NodePort");
    assert.equal(service.spec.ports[0].nodePort, 30051);
    assert.deepEqual(compute.network.providerHarness, {
      namespace: "openshell-system",
      podLabels: {
        "app.kubernetes.io/name": "openshell",
        "app.kubernetes.io/instance": "openshell-gateway",
      },
      address: service.spec.clusterIP,
      port: 8080,
    });
    const namespaceList = JSON.parse(
      (
        await execute(
          "kubectl",
          [...kubectl, "get", "namespaces", "--selector", "openclaw.dev/namespace", "-o", "json"],
          { cwd: repository, env: environment, maxBuffer: 4 * 1024 * 1024 },
        )
      ).stdout,
    );
    assert.equal(namespaceList.items.length, 1);
    const namespace = namespaceList.items[0].metadata.name;
    assert.equal(
      namespaceList.items[0].metadata.labels["openshell.ai/openclaw-workspace"],
      undefined,
    );

    const { port: gatewayPort, close } = await forwardGateway(
      t,
      kubectl,
      environment,
      "openshell-system",
    );
    const gateway = new GrpcOpenShellGatewayClient({
      endpoint: `http://127.0.0.1:${gatewayPort}`,
      auth: { mode: "unauthenticated" },
    });
    t.after(() => gateway.close());
    const workspace = await gateway.getWorkspace(namespace, AbortSignal.timeout(10_000));
    assert.equal(workspace?.name, namespace);
    assert.equal(workspace?.labels["app.kubernetes.io/managed-by"], "openclaw-enterprise");

    // Compose retains permission to bootstrap another OCE Namespace, and its
    // logical Workspace still belongs to OpenShell rather than an operator chart.
    const { stdout: additional } = await execute(
      occ,
      ["namespace", "create", `compose-${suffix}`, "--output", "json"],
      {
        cwd: repository,
        env: {
          ...environment,
          OCC_URL: `http://127.0.0.1:${apiPort}`,
          OCC_SERVICE_KEY_FILE: state.keyPath,
        },
      },
    );
    const created = JSON.parse(additional);
    await waitForNamespaceReady(environment, apiPort, state.keyPath, created.id);
    const { stdout: physical } = await execute(
      "kubectl",
      [
        ...kubectl,
        "get",
        "namespaces",
        "--selector",
        `openclaw.dev/namespace=${created.id}`,
        "-o",
        "json",
      ],
      { cwd: repository, env: environment },
    );
    const [tenant] = JSON.parse(physical).items;
    assert.ok(tenant);
    const addedWorkspace = await gateway.getWorkspace(
      tenant.metadata.name,
      AbortSignal.timeout(10_000),
    );
    assert.equal(addedWorkspace?.labels["openclaw.dev/namespace-id"], created.id);

    await close();
    await execute(devDown, [], {
      cwd: repository,
      env: environment,
      timeout: 300_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    assert.equal(existsSync(stateDirectory), false);
  },
);
