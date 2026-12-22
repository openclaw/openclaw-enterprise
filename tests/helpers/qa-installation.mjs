import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, copyFile, chmod, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prepareNativeAdminConfiguration } from "../../apps/controller/src/gateway/native-admin.ts";
import { renderPresetTemplate } from "../../packages/contracts/src/index.ts";
import { availablePort } from "./available-port.ts";
import { createHarnessConfiguration } from "./harness-configuration.ts";
import { selectComposeSubnet } from "./compose-network.ts";
import { createNativePluginAssertions } from "./native-plugin-assertions.ts";
import { deployQaAgentAndWait } from "./qa-agent-deployment.ts";
import { runQaCommand } from "./qa-command.ts";
import { prepareHybridInstallation } from "./qa-hybrid.mjs";
import { stopQaAgentForCleanup } from "./qa-repository.ts";
import { grantQaRepositoryBranch, readQaRepositoryRegistry } from "./qa-repository-preparation.ts";
import { dumpYaml, loadYaml } from "./kubernetes-yaml.ts";
import { waitFor } from "./qa-wait.ts";
import {
  protectedText,
  protectedModelApiKey,
  registerQaSecret,
  redactedQaTail,
} from "./qa-secrets.ts";
import { createResourceScope } from "../fixtures/repository-credentials/resources.ts";

export {
  deployQaAgentAndWait,
  describeDeploymentObservation,
  describeDeploymentRuntime,
} from "./qa-agent-deployment.ts";
export { imageBuildFailureOutput, recordImageBuildFailure, runQaCommand } from "./qa-command.ts";

const repository = resolve(import.meta.dirname, "../..");
export function launcherEnvironment() {
  // Enroll credentials after startup. Keep model, sender and GitHub observer
  // credentials out of the launcher.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !/^(?:OCC_|OPENAI_|CODEX_|SLACK_|GH_|GITHUB_TOKEN|OPENCLAW_DEV_)/.test(name),
    ),
  );
  for (const name of [
    "OCC_DEVELOPMENT_K3S_IMAGE",
    "OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE",
    "OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR",
    "OCC_DEVELOPMENT_K3D_DNS_RESOLVER",
    "OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT",
    "NODE_BASE_IMAGE",
  ]) {
    if (process.env[name]) {
      env[name] = process.env[name];
    }
  }
  return env;
}

// The Helm Installation file omits routing. Inspect what the running API accepted.
export async function installedQaGatewayRouting(f) {
  if (f.controlPlane === "compose") {
    return f.configuration.drivers.compute.configuration.gatewayRouting;
  }
  const { configurations } = await f.api("GET", "/installation/driver-configurations");
  const routing = configurations.find(({ capability }) => capability === "compute")
    ?.startupConfiguration?.gatewayRouting;
  assert.ok(routing, "QA requires the installed Compute Gateway routing configuration");
  return routing;
}

export async function managedQaHarnessPod(f, agent, { requireReady = true } = {}) {
  const { managedHarnessPodSelector, assertManagedHarnessBinding } =
    await import("./openshell-kubernetes-real.mjs");
  // The managed workload keeps its identity across revisions. OCC identifies
  // the active revision and the Sandbox identifies the worker that serves it.
  const selector = managedHarnessPodSelector(agent.namespaceId, agent.id);
  const pods = JSON.parse(await f.kubectl("get", "pods", "-A", "-l", selector, "-o", "json"));
  // A failed startup can leave a worker available for logs before it is Ready.
  const matches = pods.items.filter(
    (pod) =>
      !pod.metadata.deletionTimestamp &&
      (!requireReady ||
        pod.status.conditions?.some(({ type, status }) => type === "Ready" && status === "True")),
  );
  assert.equal(matches.length, 1, "expected one matching OpenShell worker");
  const [pod] = matches;
  const owner = pod.metadata.ownerReferences.find(({ kind }) => kind === "Sandbox");
  assert.ok(owner?.name, "OpenShell must own the worker");
  const sandbox = await f.resource("sandboxes.agents.x-k8s.io", owner.name, pod.metadata.namespace);
  assertManagedHarnessBinding(pod.metadata.namespace, agent.revision, sandbox, pod);
  return pod;
}

export async function createQaInstallation(
  context,
  controlPlane,
  artifacts,
  {
    repositoryInputs = true,
    launcherRepository = repository,
    imageRegistryContainer = /** @type {string | undefined} */ (undefined),
    sandboxDriver: sandbox = process.env.OCC_TEST_QA_SANDBOX_DRIVER ?? "none",
    sandboxNetworkPolicyFile = /** @type {string | undefined} */ (undefined),
    disableNativeAdmin = false,
    channelEgress = false,
  } = {},
) {
  assert.ok(["compose", "kubernetes"].includes(controlPlane));
  const engine = process.env.OCC_TEST_QA_CONTAINER_ENGINE ?? "docker";
  assert.ok(["docker", "podman"].includes(engine), "invalid QA container engine");
  assert.ok(["none", "openshell"].includes(sandbox), "invalid QA Sandbox Driver");
  if (engine === "podman") {
    assert.equal(controlPlane, "compose", "Podman browser QA selects Compose");
    assert.equal(sandbox, "openshell", "Podman browser QA uses shipped OpenShell routing");
  }
  const suffix = randomUUID().slice(0, 8);
  const cluster = `occ-dev-qa-${controlPlane === "compose" ? "c" : "k"}-${suffix}`;
  const directory = await mkdtemp(join(tmpdir(), `${cluster}-`));
  const stateDirectory = join(directory, "state");
  const ports = new Set();
  while (ports.size < 4) {
    ports.add(await availablePort());
  }
  const [apiPort, kubePort, browserPort, postgresPort] = [...ports];
  const env = {
    ...launcherEnvironment(),
    OPENCLAW_DEV_PORT: String(apiPort),
    OCC_POSTGRES_PORT: String(postgresPort),
    OCC_DEVELOPMENT_BROWSER_PORT: String(browserPort),
    OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
    OCC_DEVELOPMENT_CONTROL_PLANE: controlPlane,
    ...(imageRegistryContainer && {
      OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER: imageRegistryContainer,
    }),
    OCC_DEVELOPMENT_SANDBOX_DRIVER: sandbox,
    OCC_DEVELOPMENT_CONTAINER_ENGINE: engine,
    OCC_DEVELOPMENT_COMPOSE_PROJECT: cluster,
    OCC_DEVELOPMENT_STATE_DIRECTORY: stateDirectory,
    OCC_DEVELOPMENT_KUBERNETES_CLUSTER: cluster,
    OCC_DEVELOPMENT_KUBERNETES_API_PORT: String(kubePort),
    OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: "900",
    ...(channelEgress ? { OCC_DEVELOPMENT_CHANNEL_EGRESS: "1" } : {}),
  };
  if (engine === "podman") {
    env.PODMAN_COMPOSE_PROVIDER = "podman-compose";
  }
  for (const [key, input] of [
    ["OCC_DEVELOPMENT_CONTROLLER_IMAGE", "OCC_TEST_QA_CONTROLLER_IMAGE"],
    ["OCC_KUBERNETES_RUNTIME_IMAGE", "OCC_TEST_QA_RUNTIME_IMAGE"],
    ["OCC_DEVELOPMENT_REPOSITORY_IMAGE", "OCC_TEST_QA_REPOSITORY_IMAGE"],
  ]) {
    if (process.env[input]) {
      env[key] = process.env[input];
    }
  }
  let repositoryInput;
  const sourceInput = repositoryInputs
    ? process.env.OCC_TEST_QA_REPOSITORY_INPUT_DIRECTORY
    : undefined;
  if (sourceInput) {
    repositoryInput = join(directory, "repository-input");
    await mkdir(repositoryInput, { mode: 0o700 });
    const registry = await readQaRepositoryRegistry(sourceInput);
    grantQaRepositoryBranch(registry, suffix);
    await writeFile(join(repositoryInput, "registry.json"), JSON.stringify(registry), {
      mode: 0o600,
    });
    for (const name of ["private-key.pem", "upstream-cidrs.json"]) {
      await copyFile(join(sourceInput, name), join(repositoryInput, name));
      await chmod(join(repositoryInput, name), 0o600);
    }
    if (controlPlane === "kubernetes") {
      env.OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY = repositoryInput;
    }
  }
  const f = {
    controlPlane,
    engine,
    sandbox,
    // Both Compose profiles serve the Console over TLS. Only Sandbox none needs a native relay.
    useNativeRelay: controlPlane === "compose" && sandbox === "none",
    directory,
    stateDirectory,
    repositoryInput,
    suffix,
    cluster,
    env,
    apiPort,
    browserPort,
    apiUrl: `http://127.0.0.1:${apiPort}`,
    agents: [],
    forwards: [],
    retained: false,
    pendingRepositories: new Set(),
    resources: createResourceScope({ cleanupTimeoutMs: 600_000 }),
    async record(name, value) {
      // API results are evidence only: a fixed JSON suffix, a confined basename,
      // and exclusive creation prevent replacing files or following symlinks.
      const file = `${controlPlane}-${name.replaceAll(/[^a-zA-Z0-9-]/g, "-")}.json`;
      await writeFile(join(artifacts, file), JSON.stringify(value, null, 2) + "\n", {
        mode: 0o600,
        flag: "wx",
      });
      return file;
    },
    async run(command, args, options = {}) {
      return runQaCommand(f, command, args, options);
    },
    async write(name, value) {
      const path = join(directory, name);
      await writeFile(path, typeof value === "string" ? value : JSON.stringify(value), {
        mode: 0o600,
      });
      return path;
    },
    kubectlArguments(...args) {
      return [
        "--kubeconfig",
        join(stateDirectory, "kubeconfig"),
        "--context",
        `k3d-${cluster}`,
        ...args,
      ];
    },
    async kubectl(...args) {
      return f.run("kubectl", f.kubectlArguments(...args));
    },
    async get(kind, name, namespace) {
      return f.resource(kind, name, namespace);
    },
    waitFor,
    async resource(kind, name, namespace) {
      return JSON.parse(
        await f.kubectl(...(namespace ? ["-n", namespace] : []), "get", kind, name, "-o", "json"),
      );
    },
    async apply(object) {
      const path = await f.write(`apply-${randomUUID()}.json`, object);
      await f.kubectl("apply", "-f", path);
    },
    async api(method, path, body, { onMeta, onNamespaceNotReady, expectedErrorPath } = {}) {
      const response = await fetch(f.apiUrl + path, {
        method,
        headers: {
          "x-api-key": f.serviceKey,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      let code = "unknown";
      if (!response.ok) {
        let namespaceNotReady = false;
        let errorPath;
        try {
          const error = JSON.parse(text).error;
          const candidate = error?.code;
          errorPath = error?.details?.[0]?.path;
          namespaceNotReady = candidate === "NAMESPACE_NOT_READY";
          if (typeof candidate === "string" && /^[A-Z][A-Z0-9_]{0,79}$/.test(candidate)) {
            code = redactedQaTail(candidate, f.env, { lines: 1, lineChars: 80 });
          }
        } catch {
          // Do not print an unstructured error body or provider response.
        }
        if (expectedErrorPath !== undefined) {
          assert.ok(errorPath === expectedErrorPath, `Expected OCC to reject ${expectedErrorPath}`);
        }
        if (!response.redirected && response.status === 409 && namespaceNotReady) {
          onNamespaceNotReady?.();
        }
      }
      assert.ok(response.ok, `OCC ${method} ${path}: HTTP ${response.status} (${code})`);
      if (text) {
        const { data, meta } = JSON.parse(text);
        onMeta?.(meta);
        return data;
      }
    },
    async serviceContainerId(service, { all = false } = {}) {
      const id = (
        await f.run(engine, [
          "ps",
          ...(all ? ["--all"] : []),
          "--quiet",
          "--filter",
          `label=com.docker.compose.project=${cluster}`,
          "--filter",
          `label=com.docker.compose.service=${service}`,
        ])
      ).trim();
      assert.equal(id.split(/\s+/).filter(Boolean).length, 1, `one ${service} container`);
      return id;
    },
    async compose(...args) {
      return f.run(engine, [
        "compose",
        // This fixture pins podman-compose above and recreates the launcher's containers.
        ...(engine === "podman" ? ["--in-pod=false"] : []),
        "-p",
        cluster,
        "-f",
        f.composeRoutingFile ?? join(stateDirectory, "compose.yaml"),
        ...(f.consoleThemeComposeFile === undefined ? [] : ["-f", f.consoleThemeComposeFile]),
        ...(f.nativeAdminComposeFile === undefined ? [] : ["-f", f.nativeAdminComposeFile]),
        ...args,
      ]);
    },
    async saveInstallation(configuration) {
      await writeFile(join(stateDirectory, "installation.yaml"), dumpYaml(configuration), {
        mode: 0o600,
      });
      f.configuration = configuration;
      if (controlPlane === "compose") {
        await f.compose(
          "up",
          "-d",
          "--no-deps",
          "--force-recreate",
          "controller",
          "worker-kubernetes",
        );
      } else {
        await f.apply({
          apiVersion: "v1",
          kind: "Secret",
          metadata: { name: "occ-installation-startup", namespace: f.state.platformNamespace },
          stringData: { "installation.yaml": dumpYaml(configuration) },
        });
        for (const name of ["openclaw-enterprise-api", "openclaw-enterprise-worker"]) {
          await f.kubectl(
            "-n",
            f.state.platformNamespace,
            "rollout",
            "restart",
            `deployment/${name}`,
          );
          await f.kubectl(
            "-n",
            f.state.platformNamespace,
            "rollout",
            "status",
            `deployment/${name}`,
            "--timeout=300s",
          );
        }
      }
      await waitFor("OCC after configuration", async () => {
        try {
          return await f.api("GET", "/installation");
        } catch {
          return undefined;
        }
      });
    },
    async pods(agent, role) {
      const data = JSON.parse(
        await f.kubectl(
          "get",
          "pods",
          "-A",
          "-l",
          `openclaw.dev/agent=${agent.id},openclaw.dev/workload-role=${role}`,
          "-o",
          "json",
        ),
      );
      return data.items.filter(
        (pod) =>
          !pod.metadata.deletionTimestamp &&
          pod.metadata.labels["openclaw.dev/revision"] === agent.revision.id &&
          pod.status.conditions?.some(
            (condition) => condition.type === "Ready" && condition.status === "True",
          ),
      );
    },
    async pod(agent, role) {
      const pods = await f.pods(agent, role);
      assert.equal(pods.length, 1, `one Ready ${role} Pod must belong to the exact Agent revision`);
      return pods[0];
    },
    async execRole(agent, role, args) {
      const pod = await f.pod(agent, role);
      return {
        stdout: await f.kubectl(
          "-n",
          pod.metadata.namespace,
          "exec",
          pod.metadata.name,
          "-c",
          role,
          "--",
          ...args,
        ),
        label: pod.metadata.uid,
      };
    },
    async gatewayUrl(agent) {
      const pod = await f.pod(agent, "gateway");
      const port = await availablePort();
      const child = spawn(
        "kubectl",
        [
          "--kubeconfig",
          join(stateDirectory, "kubeconfig"),
          "--context",
          `k3d-${cluster}`,
          "-n",
          pod.metadata.namespace,
          "port-forward",
          "--address",
          "127.0.0.1",
          `pod/${pod.metadata.name}`,
          `${port}:http`,
        ],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      f.forwards.push(child);
      await new Promise((accept, reject) => {
        const timer = setTimeout(() => reject(new Error("gateway forward timed out")), 30_000);
        child.once("error", reject);
        child.once("exit", () => {
          clearTimeout(timer);
          reject(new Error("gateway forward exited"));
        });
        child.stdout.on("data", (chunk) => {
          if (chunk.toString().includes("Forwarding from")) {
            clearTimeout(timer);
            accept();
          }
        });
      });
      const secretName = pod.spec.containers
        .find((c) => c.name === "gateway")
        .env.find((item) => item.name === "OPENCLAW_GATEWAY_PASSWORD").valueFrom.secretKeyRef;
      const secret = await f.resource("secret", secretName.name, pod.metadata.namespace);
      const gatewayPassword = Buffer.from(secret.data[secretName.key], "base64").toString();
      registerQaSecret(gatewayPassword);
      return {
        url: `http://127.0.0.1:${port}`,
        gatewayPassword,
        pod,
        close: async () => {
          child.kill("SIGTERM");
        },
      };
    },
    async deployAndWait(agent) {
      return deployQaAgentAndWait(f, agent);
    },
  };
  // One resource scope attempts every cleanup, even when the installation
  // must be retained. Later-acquired browsers, trust entries, and relays close first.
  context.after(() => f.resources.close());
  f.resources.after(async () => {
    f.closing = true;
    if (f.pendingAgentCreates) {
      f.retained = true;
    }
    for (const child of f.forwards) {
      child.kill("SIGTERM");
    }
    for (const agent of f.agents) {
      if (agent.stopped) {
        continue;
      }
      try {
        if (agent.qaOwner) {
          if (!agent.qaOwner.closed) {
            f.retained = true;
            continue;
          }
          await stopQaAgentForCleanup(f, agent);
          continue;
        }
        await f.api("POST", `/namespaces/${agent.namespaceId}/agents/${agent.id}/stop`);
        await waitFor(
          "Agent stop",
          async () =>
            !(await f.api("GET", `/namespaces/${agent.namespaceId}/agents/${agent.id}`))
              .activeRevisionId,
        );
      } catch {
        f.retained = true;
      }
    }
    // Every in-flight repository Agent owns a cleanup obligation. One successful
    // worker must never clear another worker's uncertain session.
    if (f.retained || f.pendingRepositories.size > 0) {
      throw new Error(
        `QA cleanup requires recovery; retained owned installation at ${stateDirectory}`,
      );
    }
    try {
      await stat(join(stateDirectory, "state.json"));
    } catch (error) {
      if (error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    await f.run(join(launcherRepository, "scripts/dev-down"), [], { timeout: 300_000 });
    await f.cleanupRepositoryInputs?.();
  });
  await f.record("ownership", {
    cluster,
    stateDirectory,
    controlPlane,
    base: process.env.OCC_TEST_QA_SOURCE_SHA ?? "working-tree",
  });
  if (controlPlane === "compose") {
    const subnet = await selectComposeSubnet({
      runDocker: async (args) => {
        if (engine === "podman" && args[1] === "inspect") {
          // Podman exposes subnets at the top level. Normalize its inventory
          // for the shared selector, which owns address and overlap validation.
          const networks = JSON.parse(
            await f.run(engine, ["network", "inspect", ...args.slice(4)]),
          );
          return networks
            .map((network) =>
              JSON.stringify(network.subnets?.map(({ subnet }) => ({ Subnet: subnet })) ?? []),
            )
            .join("\n");
        }
        return f.run(engine, args);
      },
      subnet: env.OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR,
    });
    env.OCC_DEVELOPMENT_TRUSTED_BRIDGE_CIDR = subnet;
    await f.record("compose-network", { subnet });
  }
  const started = await f.run(
    join(launcherRepository, "scripts/dev-up"),
    sandboxNetworkPolicyFile ? ["--sandbox-network-policy-file", sandboxNetworkPolicyFile] : [],
    { timeout: 1_100_000, captureStartupTimings: true },
  );
  assert.match(
    started,
    controlPlane === "compose" ? /Control plane: Compose/ : /Deployment: Kubernetes only/,
  );
  f.state = JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8"));
  assert.equal(f.state.cluster, cluster);
  assert.equal(f.state.sandboxDriver, sandbox);
  f.serviceKey = JSON.parse(
    await protectedText(join(stateDirectory, "initial-admin-service-key.json"), "bootstrap key"),
  ).data.key;
  registerQaSecret(f.serviceKey);
  f.installation = await f.api("GET", "/installation");
  f.defaultNamespace = await waitFor("default Namespace ready after shipped startup", async () => {
    const namespace = (await f.api("GET", "/namespaces")).find((ns) => ns.name === "default");
    return namespace?.status === "ready" && namespace;
  });
  f.configuration = loadYaml(await readFile(join(stateDirectory, "installation.yaml"), "utf8"));
  f.namespace = f.defaultNamespace;
  if (f.useNativeRelay) {
    // Check the default Namespace before routing switches to a new one.
    await loadQaPresets(f);
    await prepareHybridInstallation(f);
  } else if (controlPlane === "compose") {
    // Exercise the launcher's TLS proxy and routing, not the synthetic ingress
    // used to qualify the Compose profile without a Sandbox Driver.
    f.consoleUrl = f.state.browserOrigin;
    f.browserCA = join(stateDirectory, "browser-ca.crt");
    const compose = loadYaml(await readFile(join(stateDirectory, "compose.yaml"), "utf8"));
    f.credentials = {
      email: compose.services.bootstrap.environment.OPENCLAW_DEV_EMAIL,
      password: await protectedText(
        join(stateDirectory, "initial-admin-password"),
        "bootstrap password",
        { trim: false },
      ),
    };
    // Theme and Preset preparation recreate these containers. Keep the exact
    // addresses admitted by the launcher's private Envoy NetworkPolicy.
    for (const service of ["controller", "worker-kubernetes"]) {
      const id = await f.serviceContainerId(service, { all: true });
      const networks = JSON.parse(
        await f.run(engine, ["inspect", "--format", "{{json .NetworkSettings.Networks}}", id]),
      );
      const network = networks[`${cluster}_development`];
      assert.ok(network?.IPAddress, `${service} must use the owned development network`);
      const endpoint = {
        ...compose.services[service].networks.development,
        ipv4_address: network.IPAddress,
      };
      if (engine === "podman" && service === "controller") {
        // The browser proxy survives controller replacement and can keep the old
        // IP-to-MAC mapping past the login deadline. Reuse this controller’s pair.
        assert.match(network.MacAddress, /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i);
        endpoint.mac_address = network.MacAddress;
      }
      compose.services[service].networks.development = endpoint;
    }
    // podman-compose cannot merge a null network entry with an override map.
    // Use a complete private snapshot, preserving the launcher's recorded file.
    f.composeRoutingFile = await f.write("private-routing.compose.json", compose);
  } else {
    f.consoleUrl = `https://console.${cluster}.oce.localhost:${browserPort}`;
    f.browserCA = join(stateDirectory, "browser-ca.crt");
    f.credentials = {
      email: "admin@development.openclaw.invalid",
      password: await protectedText(
        join(stateDirectory, "initial-admin-password"),
        "bootstrap password",
      ),
    };
  }
  registerQaSecret(f.credentials.password);
  assertQaConsoleReady(f);
  await loadQaPresets(f);
  if (disableNativeAdmin) {
    if (controlPlane === "compose") {
      f.nativeAdminComposeFile = await f.write("http-chat.compose.json", {
        services: { controller: { environment: { OCC_AGENT_NATIVE_ADMIN_ENABLED: "false" } } },
      });
      await f.compose("up", "-d", "--no-deps", "--force-recreate", "controller");
    } else {
      await f.kubectl(
        "-n",
        f.state.platformNamespace,
        "set",
        "env",
        "deployment/openclaw-enterprise-api",
        "OCC_AGENT_NATIVE_ADMIN_ENABLED=false",
      );
      await f.kubectl(
        "-n",
        f.state.platformNamespace,
        "rollout",
        "status",
        "deployment/openclaw-enterprise-api",
        "--timeout=300s",
      );
    }
    await f.waitFor("HTTP API with native browser access disabled", async () => {
      try {
        return await f.api("GET", "/installation");
      } catch {
        return undefined;
      }
    });
  }
  await f.record("startup", {
    installationId: f.installation.id,
    defaultNamespaceId: f.defaultNamespace.id,
    namespaceId: f.namespace.id,
    presets: f.presets.map(({ id, name }) => ({ id, name })),
    sandboxDriver: sandbox,
    containerEngine: engine,
  });
  return f;
}

export async function loadQaPresets(f) {
  // Compose with OpenShell must first opt in to bundled defaults.
  f.presets =
    f.controlPlane === "compose" && f.sandbox === "openshell"
      ? await prepareQaBundledPresets(f)
      : await f.api("GET", `/namespaces/${f.namespace.id}/presets`);
  if (f.sandbox === "none" || f.controlPlane === "compose") {
    assert.deepEqual(f.presets.map((p) => p.name).sort(), [
      "Standard Codex",
      "Standard OpenClaw",
      "default-codex",
    ]);
  }
}

export async function prepareQaBundledPresets(f) {
  f.configuration.presets = { includeDefaults: true };
  await f.saveInstallation(f.configuration);
  return f.api("GET", `/namespaces/${f.namespace.id}/presets`);
}

export async function prepareQaConsoleTheme(f) {
  const themeDirectory = join(f.directory, "console-theme");
  await mkdir(themeDirectory);
  for (const name of ["theme.json", "logo.png"]) {
    await copyFile(
      join(repository, "deploy/examples/console-theme", name),
      join(themeDirectory, name),
    );
  }
  if (f.controlPlane === "compose") {
    f.consoleThemeComposeFile = await f.write("console-theme.compose.json", {
      services: {
        controller: {
          environment: { OCC_CONSOLE_THEME_DIR: "/etc/openclaw/console-theme" },
          volumes: [
            {
              type: "bind",
              source: themeDirectory,
              target: "/etc/openclaw/console-theme",
              read_only: true,
              bind: { selinux: "z" },
            },
          ],
        },
      },
    });
    await f.compose("up", "-d", "--no-deps", "--force-recreate", "controller");
  } else {
    const namespace = f.state.platformNamespace;
    await f.apply({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: { name: "qa-console-theme", namespace },
      data: { "theme.json": await readFile(join(themeDirectory, "theme.json"), "utf8") },
      binaryData: {
        "logo.png": (await readFile(join(themeDirectory, "logo.png"))).toString("base64"),
      },
    });
    await f.run("helm", [
      "upgrade",
      "openclaw-enterprise",
      join(repository, "deploy/helm/openclaw-enterprise"),
      "--kubeconfig",
      join(f.stateDirectory, "kubeconfig"),
      "--kube-context",
      `k3d-${f.cluster}`,
      "--namespace",
      namespace,
      "--reuse-values",
      "--set",
      "api.consoleTheme.configMapName=qa-console-theme",
      "--set-string",
      "api.consoleTheme.checksum=qa-first",
    ]);
    await f.kubectl(
      "-n",
      namespace,
      "rollout",
      "status",
      "deployment/openclaw-enterprise-api",
      "--timeout=300s",
    );
  }
  await waitFor("mounted console theme after API restart", async () => {
    try {
      const response = await fetch(f.apiUrl + "/console/login");
      return response.ok && (await response.text()).includes("<title>Example Agents</title>");
    } catch {
      return false;
    }
  });
}

export async function prepareQaPluginCatalogs(f) {
  f.configuration.drivers.plugin = [
    { id: "occ-plugin", configuration: {} },
    { id: "codex-plugin", configuration: { catalogSource: "hosted" } },
  ];
  await f.saveInstallation(f.configuration);
  const { capabilities } = await f.api("GET", "/installation");
  // Codex exposes both hosted and combined catalogs. Check every row regardless of order.
  const catalogs = capabilities.pluginCatalogs
    .map(({ harnessId, pluginDiscovery, pluginPolicies }) => [
      harnessId,
      pluginDiscovery?.catalog,
      pluginPolicies.driver.id,
      pluginDiscovery?.credential,
    ])
    .sort();
  assert.deepEqual(catalogs, [
    ["codex", "combined", "occ-plugin", "none"],
    ["codex", "default", "codex-plugin", "required"],
    ["openclaw", "combined", "occ-plugin", "none"],
  ]);
  const path = `/namespaces/${f.namespace.id}/agents/plugins`;
  const { plugins } = await f.api("POST", path, { harnessId: "openclaw", q: "Google Workspace" });
  assert.ok(plugins.some(({ id }) => id === "occ-plugin:google@2.0.0"));
  // This shared setup runs before any account is enrolled. Hosted reads need a Source.
  await assert.rejects(
    f.api("POST", path, { harnessId: "codex", q: "Linear" }),
    /HTTP 400 \(PLUGIN_DISCOVERY_CREDENTIALS_REJECTED\)/,
  );
  await f.record("plugin-catalogs", catalogs);
}

export async function cleanupQaScenario(f, owner, step) {
  owner.closed = true;
  for (const agent of f?.agents ?? []) {
    if (agent.qaOwner === owner && !agent.stopped) {
      await step(
        "ordinary Agent cleanup",
        async () => {
          const stopped = await stopQaAgentForCleanup(f, agent);
          assert.ok(stopped, "QA Agent cleanup requires recovery");
          return true;
        },
        () => [agent.id],
      );
    }
  }
}

export function createQaChatPeer(f, agent) {
  return createQaAgent(f, agent.preset, undefined, `${agent.qaScenario}-other`, {
    apiKeyAuth: true,
    httpChat: true,
    owner: agent.qaOwner,
  });
}

/**
 * @param {string} [browserOrigin]
 * @param {{ apiKeyAuth?: boolean, httpChat?: boolean, owner?: { closed: boolean } }} [options]
 */
export async function createQaAgent(f, presetName, browserOrigin, nameSuffix = "", options = {}) {
  const { apiKeyAuth = false, httpChat = false, owner } = options;
  assert.ok(!f.closing && !owner?.closed, "QA cleanup already started");
  assert.ok(!f.retained, "unresolved cleanup prevents new Agent work");
  // The Preset list returns summaries; the exact Preset carries the template.
  const selected = f.presets.find((value) => value.name === `Standard ${presetName}`);
  assert.ok(selected, `Standard ${presetName} Preset must be available`);
  assert.equal(selected.namespaceId, f.namespace.id, "Preset must belong to the QA Namespace");
  const preset = await f.api("GET", `/namespaces/${selected.namespaceId}/presets/${selected.id}`);
  const codex = presetName === "Codex";
  const codexAccountLogin = codex && !apiKeyAuth;
  const credential = apiKeyAuth
    ? await protectedModelApiKey()
    : await protectedText(
        process.env[
          codexAccountLogin ? "OCC_TEST_QA_CODEX_TOKEN_FILE" : "OCC_TEST_QA_OPENAI_KEY_FILE"
        ],
        "model credential",
      );
  const model =
    process.env[codex ? "OCC_TEST_QA_CODEX_MODEL" : "OCC_TEST_QA_OPENAI_MODEL"] || "gpt-6-luna";
  const rendered = renderPresetTemplate(preset.template, {
    name: `qa-${f.suffix}-${presetName}${nameSuffix}`,
    model,
  });
  const values = rendered.configuration.values;
  // Standard OpenClaw defaults to embedded execution. OpenShell requires a
  // dedicated worker and a complete model catalog for that worker.
  if (!codex && f.sandbox === "openshell") {
    rendered.agent.executionMode = "dedicated";
    values.models.providers.openai.models = createHarnessConfiguration(
      "openclaw",
      model,
    ).models.providers.openai.models;
  }
  const pluginDriverId = codex ? "codex-plugin" : "occ-plugin";
  assert.ok(
    f.configuration.drivers.plugin?.some(({ id }) => id === pluginDriverId),
    "prepare the preset before starting parallel Agent scenarios",
  );
  if (process.env.OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE === "danger-full-access") {
    assert.ok(httpChat, "Container-only verification requires the explicit HTTP chat scenario.");
    if (codex) {
      values.plugins.entries.codex.config.appServer.sandbox = "danger-full-access";
      // A named workspace network profile supersedes the legacy sandbox selector.
      // Kubernetes NetworkPolicies remain the network boundary for this explicit test mode.
      values.plugins.entries.codex.config.appServer.networkProxy = { enabled: false };
    }
  }
  if (httpChat) {
    // Exercise Compute defaults without a native browser launch or endpoint opt-in.
    delete values.gateway.http;
    values.gateway.controlUi = { enabled: false };
  } else {
    values.gateway.http = { endpoints: { chatCompletions: { enabled: true } } };
  }
  values.gateway.controlUi = {
    ...values.gateway.controlUi,
    ...(browserOrigin ? { allowedOrigins: [browserOrigin] } : {}),
  };
  values.agents.defaults.skipBootstrap = true;
  const name = `${rendered.agent.name}-model`;
  const modelCredential = await f.api("POST", `/namespaces/${f.namespace.id}/credential-sources`, {
    name,
    type: "static",
    config: { provider_preset: codexAccountLogin ? "codex-pat" : "openai" },
    secret: credential,
  });
  const auth = { method: "credential_source", sourceId: modelCredential.id };
  const configuration = await f.api("POST", `/namespaces/${f.namespace.id}/configurations`, {
    ...rendered.configuration,
    kind: "agent",
  });
  // A create can commit without returning its ID. Never guess which Agent to
  // stop. Once identified, bind it to this worker before provisioning can fail.
  assert.ok(!f.closing && !owner?.closed, "QA cleanup already started");
  assert.ok(!f.retained, "unresolved cleanup prevents new Agent work");
  f.pendingAgentCreates = (f.pendingAgentCreates ?? 0) + 1;
  let agent;
  try {
    agent = await f.api("POST", `/namespaces/${f.namespace.id}/agents`, {
      ...rendered.agent,
      configurationId: configuration.id,
      harnessAuth: auth,
      credentialSources: [{ sourceId: modelCredential.id }],
    });
    assert.ok(
      typeof agent?.id === "string" &&
        /^[A-Za-z0-9_-]+$/.test(agent.id) &&
        agent.namespaceId === f.namespace.id &&
        agent.name === rendered.agent.name &&
        !f.agents.some((known) => known.id === agent.id) &&
        !("qaPending" in agent || "stopped" in agent),
      "Expected a unique QA Agent in the selected Namespace",
    );
    agent.qaOwner = owner;
    agent.preset = presetName;
    agent.qaScenario = nameSuffix;
    f.agents.push(agent);
    assert.ok(!f.closing && !owner?.closed, "QA Agent created during cleanup");
  } catch (error) {
    f.retained = true;
    throw error;
  } finally {
    f.pendingAgentCreates--;
  }
  agent.configuration = configuration;
  agent.harnessAuth = auth;
  if (!f.useNativeRelay && !httpChat) {
    // Persist the same native access opt-in as Agent provisioning, including the required scope header.
    const nativeValues = prepareNativeAdminConfiguration(values, {
      publicOrigin: f.consoleUrl,
      installationId: f.installation.id,
      agent,
      domain: `agents.${f.cluster}.oce.localhost`,
    });
    // Later provider changes must start from the admitted native-admin configuration.
    agent.configuration = await f.api(
      "PATCH",
      `/namespaces/${f.namespace.id}/configurations/${configuration.id}`,
      { values: nativeValues },
    );
  }
  await f.api("POST", `/namespaces/${f.namespace.id}/agents/${agent.id}/runtime-credentials`, {});
  await f.deployAndWait(agent);
  agent.native = createNativePluginAssertions({
    gatewayUrl: (a) => f.gatewayUrl(a),
    execGateway: (a, args) => f.execRole(a, "gateway", args),
    execCodex: (a, args) => f.execRole(a, "agent", args),
    waitFor,
    proofMode: codex ? "codex" : "openclaw",
    readRuntimeLogs: ({ namespaceId, agentId, revisionId, source }) =>
      f.api(
        "GET",
        `/namespaces/${namespaceId}/agents/${agentId}/deployments/${revisionId}/runtime/logs?source=${source}&tailLines=100`,
      ),
    recordRuntimeLogs: (record) =>
      f.record(`${record.agentId}-${record.revisionId}-turn-failure-logs-${randomUUID()}`, record),
  });
  return agent;
}

export { repository };

/**
 * @typedef {{
 *   consoleUrl: string,
 *   credentials: import("./auth-session.ts").SignInCredentials,
 * }} QaConsoleBindings
 */

/**
 * @template {object} Fixture
 * @param {Fixture} fixture
 * @returns {asserts fixture is Fixture & QaConsoleBindings}
 */
function assertQaConsoleReady(fixture) {
  assert.ok(
    "consoleUrl" in fixture && typeof fixture.consoleUrl === "string",
    "expected the QA Console URL",
  );
  const credentials = "credentials" in fixture ? fixture.credentials : undefined;
  assert.ok(
    credentials !== null &&
      typeof credentials === "object" &&
      "email" in credentials &&
      typeof credentials.email === "string" &&
      "password" in credentials &&
      typeof credentials.password === "string",
    "expected the QA sign-in credentials",
  );
}
