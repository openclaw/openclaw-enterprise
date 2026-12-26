import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants, existsSync } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test, { before } from "node:test";
import {
  renderPresetTemplate,
  validatePresetTemplate,
} from "../../packages/contracts/src/index.ts";
import { asRecord } from "../../packages/utils/src/objects.ts";
import { devUpUnrelatedImage, prepareDevUpImage } from "../../scripts/ci/prepare.ts";
import { availablePort } from "../helpers/available-port.ts";
import { runDevUpModelProviderCase } from "../helpers/dev-up-model-provider.ts";

const repository = resolve(import.meta.dirname, "../..");
const selected = process.env.OCC_TEST_DEV_UP_K3D_REAL === "1";
const skipReason = selected
  ? false
  : "Set OCC_TEST_DEV_UP_K3D_REAL=1 to run the real development profile.";

const requiredStandaloneTools = ["docker", "k3d", "kubectl", "helm"] as const;
const forbiddenStandaloneTools = ["git", "node", "npm", "pnpm", "python", "python3", "yq"] as const;
const basicPosixTools = [
  "sh",
  "env",
  "true",
  "false",
  "test",
  "[",
  "uname",
  "id",
  "mkdir",
  "rm",
  "cp",
  "mv",
  "ln",
  "cat",
  "chmod",
  "chown",
  "mktemp",
  "readlink",
  "dirname",
  "basename",
  "sleep",
  "kill",
  "head",
  "tail",
  "tr",
  "sed",
  "grep",
  "awk",
  "wc",
  "sort",
  "cut",
  "date",
  "printf",
  "echo",
  "ls",
] as const;

type RunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeout?: number;
  killSignal?: NodeJS.Signals;
};

type RunResult = {
  stdout: string;
  stderr: string;
};

function runCommand(
  command: string,
  args: string[],
  {
    cwd = repository,
    env = process.env,
    signal,
    timeout = 120_000,
    killSignal = "SIGTERM",
  }: RunOptions = {},
): Promise<RunResult> {
  signal?.throwIfAborted();
  return new Promise((resolveRun, reject) => {
    let result: (RunResult & { error: Error | null }) | undefined;
    const child = execFile(
      command,
      args,
      {
        cwd,
        env,
        ...(signal === undefined ? {} : { signal }),
        timeout,
        killSignal,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        result = { error, stdout, stderr };
      },
    );
    const deadline = setTimeout(() => child.kill("SIGKILL"), timeout + 10_000);
    deadline.unref();
    let force: NodeJS.Timeout | undefined;
    const abort = () => {
      force = setTimeout(() => child.kill("SIGKILL"), 10_000);
      force.unref();
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.once("close", (_code, terminationSignal) => {
      clearTimeout(force);
      clearTimeout(deadline);
      signal?.removeEventListener("abort", abort);
      if (!result) {
        reject(new Error("Command closed without a result"));
        return;
      }
      const { error, stdout, stderr } = result;
      if (error) {
        Object.assign(error, {
          stdout,
          stderr,
          forcedTermination: killSignal === "SIGTERM" && terminationSignal === "SIGKILL",
        });
        reject(error);
      } else {
        resolveRun({ stdout, stderr });
      }
    });
  });
}

function ownField(value: unknown, key: string): unknown {
  return value == null ? undefined : Object.getOwnPropertyDescriptor(value, key)?.value;
}

function jsonRecord(value: unknown, ...path: string[]): Record<string, unknown> {
  for (const key of path) {
    value = asRecord(value)?.[key];
  }
  const object = asRecord(value);
  assert.ok(object, `Expected JSON object at ${path.join(".") || "<root>"}`);
  return object;
}

function jsonArray(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `Expected JSON array for ${label}`);
  return value;
}

function stringField(value: unknown, label: string): string {
  assert.ok(typeof value === "string", `Expected string for ${label}`);
  return value;
}

async function resolveExecutableOnPath(name: string, pathEnv: string): Promise<string | undefined> {
  for (const directory of pathEnv.split(delimiter)) {
    if (!directory) {
      continue;
    }
    const candidate = join(directory, name);
    try {
      await access(candidate, fsConstants.X_OK);
      const details = await stat(candidate);
      if (details.isFile()) {
        return candidate;
      }
    } catch {
      // Keep scanning PATH entries until an executable file matches.
    }
  }
  return undefined;
}

async function createRestrictedStandalonePath(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const hostPath = process.env.PATH ?? "";
  const linked = new Set<string>();
  const linkTool = async (name: string, target: string) => {
    if (linked.has(name)) {
      return;
    }
    await symlink(target, join(directory, name));
    linked.add(name);
  };

  for (const tool of requiredStandaloneTools) {
    const target = await resolveExecutableOnPath(tool, hostPath);
    assert.ok(target, `Required standalone prerequisite ${tool} must be available on PATH`);
    await linkTool(tool, target);
  }
  for (const util of basicPosixTools) {
    const target = await resolveExecutableOnPath(util, hostPath);
    if (target) {
      await linkTool(util, target);
    }
  }
  // Preserve host Docker credential helpers when present without exposing any dev tools.
  for (const pathEntry of hostPath.split(delimiter)) {
    if (!pathEntry) {
      continue;
    }
    let entries: string[];
    try {
      entries = await readdir(pathEntry);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.startsWith("docker-credential-") || linked.has(entry)) {
        continue;
      }
      const candidate = join(pathEntry, entry);
      try {
        await access(candidate, fsConstants.X_OK);
        if ((await stat(candidate)).isFile()) {
          await linkTool(entry, candidate);
        }
      } catch {
        // Ignore unreadable or non-executable entries.
      }
    }
  }
  for (const forbidden of forbiddenStandaloneTools) {
    assert.equal(
      existsSync(join(directory, forbidden)),
      false,
      `Forbidden development tool ${forbidden} must not exist on standalone PATH`,
    );
  }
}

async function buildStandaloneOcc(
  outputPath: string,
  {
    controllerImage,
    runtimeImage,
    chartVersion,
  }: {
    controllerImage: string;
    runtimeImage: string;
    chartVersion?: string;
  },
  signal?: AbortSignal,
): Promise<void> {
  const pkg = "github.com/openclaw/openclaw-enterprise/internal/occdev";
  const ldflags = [
    `-X ${pkg}.ReleaseControllerImage=${controllerImage}`,
    `-X ${pkg}.ReleaseRuntimeImage=${runtimeImage}`,
    ...(chartVersion === undefined ? [] : [`-X ${pkg}.ReleaseChartVersion=${chartVersion}`]),
  ].join(" ");
  await runCommand(
    "go",
    ["build", "-trimpath", "-buildvcs=false", "-ldflags", ldflags, "-o", outputPath, "./cmd/occ"],
    {
      cwd: repository,
      env: process.env,
      ...(signal === undefined ? {} : { signal }),
      timeout: 300_000,
    },
  );
}

async function allocateDistinctPorts(count: number): Promise<number[]> {
  const ports = new Set<number>();
  while (ports.size < count) {
    ports.add(await availablePort());
  }
  return [...ports];
}

function createStandaloneEnv({
  standalonePath,
  xdgStateHome,
  cluster,
  apiPort,
  browserPort,
  kubernetesPort,
  chartRef,
  chartVersion,
  dockerHost,
  startupTimeoutSeconds = "600",
}: {
  standalonePath: string;
  xdgStateHome: string;
  cluster: string;
  apiPort: number;
  browserPort: number;
  kubernetesPort: number;
  chartRef: string;
  chartVersion?: string;
  dockerHost?: string;
  startupTimeoutSeconds?: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: standalonePath,
    XDG_STATE_HOME: xdgStateHome,
    OCC_DEVELOPMENT_CONTAINER_ENGINE: process.env.OCC_TEST_DEV_UP_CONTAINER_ENGINE ?? "docker",
    OCC_DEVELOPMENT_KUBERNETES_CLUSTER: cluster,
    OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT:
      process.env.OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT ?? "1",
    OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: startupTimeoutSeconds,
    OPENCLAW_DEV_PORT: String(apiPort),
    OCC_DEVELOPMENT_BROWSER_PORT: String(browserPort),
    OCC_DEVELOPMENT_KUBERNETES_API_PORT: String(kubernetesPort),
    OCC_DEVELOPMENT_CHART_REF: chartRef,
  };
  if (chartVersion !== undefined) {
    env.OCC_DEVELOPMENT_CHART_VERSION = chartVersion;
  } else {
    delete env.OCC_DEVELOPMENT_CHART_VERSION;
  }
  if (dockerHost !== undefined) {
    env.DOCKER_HOST = dockerHost;
    delete env.DOCKER_CONTEXT;
    delete env.DOCKER_TLS_VERIFY;
    delete env.DOCKER_CERT_PATH;
  }
  for (const key of [
    "OCC_DEVELOPMENT_STATE_DIRECTORY",
    "OCC_DEVELOPMENT_CONTROLLER_IMAGE",
    "OCC_KUBERNETES_RUNTIME_IMAGE",
    "OCC_DEVELOPMENT_COMPUTE_DRIVER",
    "OCC_DEVELOPMENT_CONTROL_PLANE",
    "OCC_DEVELOPMENT_SANDBOX_DRIVER",
    "OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE",
    "OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER",
    "OCC_DEVELOPMENT_SIGN_IN",
    "OCC_DEVELOPMENT_CHANNEL_EGRESS",
    "OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY",
    "OCC_DEVELOPMENT_REPOSITORY_IMAGE",
    "OCC_DEVELOPMENT_KEEP_ON_FAILURE",
    "OPENAI_API_KEY",
    "OPENAI_API_KEY_FILE",
    "CODEX_API_KEY",
    "CODEX_API_KEY_FILE",
    "OCC_URL",
    "OCC_SERVICE_KEY_FILE",
    "OCC_NAMESPACE",
  ]) {
    delete env[key];
  }
  return env;
}

async function listK3dClusters(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string[]> {
  const listed = await runCommand("k3d", ["cluster", "list", "-o", "json"], {
    cwd: repository,
    env,
    ...(signal === undefined ? {} : { signal }),
    timeout: 60_000,
  });
  const parsed: unknown = JSON.parse(listed.stdout || "[]");
  return jsonArray(parsed, "k3d cluster list").map((entry) =>
    stringField(jsonRecord(entry).name, "k3d cluster name"),
  );
}

// Both the lane and direct opt-in execution need this image on a cold engine.
// Keep the 15-minute pull retry bound, three 30-second inspections and process
// termination margin outside individual test timeouts.
before(
  async () => {
    if (selected) {
      await prepareDevUpImage();
    }
  },
  { timeout: 1_080_000 },
);

test(
  "standalone occ dev lifecycle runs outside a checkout with packaged artifacts and cleans up",
  {
    skip: skipReason,
    timeout: 1_200_000,
  },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "oce-dev-up-standalone-real-")));
    await chmod(root, 0o700);
    const xdgStateHome = join(root, "xdg-state");
    await mkdir(xdgStateHome, { mode: 0o700 });
    await chmod(xdgStateHome, 0o700);
    const stateDirectory = join(xdgStateHome, "openclaw-enterprise", "dev");
    const standaloneCwd = join(root, "standalone-cwd");
    const isolatedBinDir = join(root, "isolated-bin");
    const standalonePathDir = join(root, "standalone-path");
    const chartDir = join(root, "packaged-chart");
    await Promise.all([
      mkdir(standaloneCwd, { mode: 0o700 }),
      mkdir(isolatedBinDir, { mode: 0o700 }),
      mkdir(chartDir, { mode: 0o700 }),
    ]);
    await createRestrictedStandalonePath(standalonePathDir);

    const cluster = `occ-dev-st-${randomUUID().slice(0, 8)}`;
    // This environment is used by runDevUpModelProviderCase for fixture preparation
    // and fallback cleanup only; standalone occ invocations receive standaloneEnv
    // with OCC_DEVELOPMENT_STATE_DIRECTORY and image overrides unset.
    const cleanupEnvironment: NodeJS.ProcessEnv = {
      ...process.env,
      OCC_DEVELOPMENT_COMPUTE_DRIVER: "kubernetes",
      OCC_DEVELOPMENT_CONTROL_PLANE: "kubernetes",
      OCC_DEVELOPMENT_CONTAINER_ENGINE: process.env.OCC_TEST_DEV_UP_CONTAINER_ENGINE ?? "docker",
      OCC_DEVELOPMENT_STATE_DIRECTORY: stateDirectory,
      OCC_DEVELOPMENT_KUBERNETES_CLUSTER: cluster,
      OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT:
        process.env.OCC_DEVELOPMENT_KUBERNETES_DISK_THRESHOLD_PERCENT ?? "1",
      OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS: "600",
    };
    delete cleanupEnvironment.OCC_DEVELOPMENT_SANDBOX_DRIVER;
    for (const key of [
      "OPENAI_API_KEY",
      "OPENAI_API_KEY_FILE",
      "CODEX_API_KEY",
      "CODEX_API_KEY_FILE",
    ]) {
      delete cleanupEnvironment[key];
    }

    await runDevUpModelProviderCase(
      t,
      { root, cluster, environment: cleanupEnvironment },
      async ({ provider, signal }) => {
        const [apiPort, kubernetesPort, browserPort] = await allocateDistinctPorts(3);
        assert.ok(apiPort && kubernetesPort && browserPort);
        Object.assign(cleanupEnvironment, {
          OPENCLAW_DEV_PORT: String(apiPort),
          OCC_DEVELOPMENT_BROWSER_PORT: String(browserPort),
          OCC_DEVELOPMENT_KUBERNETES_API_PORT: String(kubernetesPort),
        });
        const prepared = await provider.prepare();
        Object.assign(cleanupEnvironment, prepared);
        delete cleanupEnvironment.DOCKER_CONTEXT;
        delete cleanupEnvironment.DOCKER_TLS_VERIFY;
        delete cleanupEnvironment.DOCKER_CERT_PATH;

        // Package the real Helm chart outside the checkout.
        await runCommand(
          "helm",
          ["package", "deploy/helm/openclaw-enterprise", "--destination", chartDir],
          { cwd: repository, env: process.env, signal, timeout: 120_000 },
        );
        const packagedEntries = (await readdir(chartDir)).filter((name) => name.endsWith(".tgz"));
        assert.equal(packagedEntries.length, 1, "expected exactly one packaged Helm chart archive");
        const packagedChart = join(chartDir, packagedEntries[0]!);

        // Stamp the standalone binary via -ldflags with the digest-pinned local images.
        const standaloneOcc = join(isolatedBinDir, "occ");
        await buildStandaloneOcc(
          standaloneOcc,
          {
            controllerImage: prepared.OCC_DEVELOPMENT_CONTROLLER_IMAGE,
            runtimeImage: prepared.OCC_KUBERNETES_RUNTIME_IMAGE,
          },
          signal,
        );

        const standaloneEnv = createStandaloneEnv({
          standalonePath: standalonePathDir,
          xdgStateHome,
          cluster,
          apiPort,
          browserPort,
          kubernetesPort,
          chartRef: packagedChart,
          dockerHost: prepared.DOCKER_HOST,
        });
        assert.equal(standaloneEnv.OCC_DEVELOPMENT_STATE_DIRECTORY, undefined);
        assert.equal(standaloneEnv.OCC_DEVELOPMENT_CONTROLLER_IMAGE, undefined);
        assert.equal(standaloneEnv.OCC_KUBERNETES_RUNTIME_IMAGE, undefined);
        assert.equal(standaloneEnv.OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE, undefined);

        // 1. Run standalone `occ dev up` outside any checkout with stripped PATH and default XDG state.
        const started = await runCommand(standaloneOcc, ["dev", "up"], {
          cwd: standaloneCwd,
          env: standaloneEnv,
          signal,
          timeout: 1_100_000,
        });
        assert.match(started.stdout, /Deployment: Kubernetes only/);
        assert.match(started.stdout, /Sandbox Driver: none/);
        assert.doesNotMatch(started.stdout, /bin\/occ/);

        // Verify default XDG state directory, private modes, and recorded standalone metadata.
        const stateParent = join(xdgStateHome, "openclaw-enterprise");
        assert.equal((await stat(stateParent)).mode & 0o777, 0o700);
        assert.equal((await stat(stateDirectory)).mode & 0o777, 0o700);
        const state = jsonRecord(
          JSON.parse(await readFile(join(stateDirectory, "state.json"), "utf8")),
        );
        assert.equal(state.repository, "");
        assert.equal(state.cluster, cluster);
        assert.equal(state.deploymentMode, "k3d");
        assert.equal(state.sandboxDriver, "none");
        assert.equal(existsSync(join(stateDirectory, "compose.yaml")), false);
        for (const file of [
          "state.json",
          "kubeconfig",
          "initial-admin-password",
          "initial-admin-service-key.json",
          "browser-tls.key",
          "gateway-ca.crt",
          "gateway-tls.key",
        ]) {
          assert.equal(
            (await stat(join(stateDirectory, file))).mode & 0o777,
            0o600,
            `${file} must be private (mode 0600)`,
          );
        }

        // Verify Go-minted gateway TLS ran without cert-manager in the live k3d cluster.
        const kubeArgs = [
          "--kubeconfig",
          join(stateDirectory, "kubeconfig"),
          "--context",
          `k3d-${cluster}`,
        ];
        const clusterNamespaces = jsonArray(
          jsonRecord(
            JSON.parse(
              (
                await runCommand("kubectl", [...kubeArgs, "get", "namespaces", "-o", "json"], {
                  cwd: standaloneCwd,
                  env: standaloneEnv,
                  signal,
                  timeout: 60_000,
                })
              ).stdout,
            ),
          ).items,
          "cluster namespaces",
        ).map((item) => stringField(jsonRecord(item, "metadata").name, "namespace name"));
        assert.equal(
          clusterNamespaces.some((name) => name.includes("cert-manager")),
          false,
          `Unexpected cert-manager namespace in live cluster: ${clusterNamespaces.join(", ")}`,
        );

        // 2. Run standalone `occ dev check` outside the checkout with stripped PATH and XDG_STATE_HOME.
        const checked = await runCommand(standaloneOcc, ["dev", "check"], {
          cwd: standaloneCwd,
          env: standaloneEnv,
          signal,
          timeout: 60_000,
        });
        assert.match(checked.stdout, /No OpenShell provisioning dependency is configured/);

        // Route the deterministic model provider fixture to this owned cluster.
        await provider.route(stateDirectory);

        // 3. Verify Console HTTPS sign-in over browser-ca.crt and shared Secure/HttpOnly session cookie.
        const browserHost = `console.${cluster}.oce.localhost`;
        const browserCA = await readFile(join(stateDirectory, "browser-ca.crt"));
        const browserRequest = (
          path: string,
          options: {
            method?: string;
            headers?: Record<string, string>;
            body?: string;
          } = {},
        ): Promise<{
          statusCode: number | undefined;
          headers: IncomingHttpHeaders;
          body: string;
        }> => {
          signal.throwIfAborted();
          return new Promise((resolveRequest, reject) => {
            const request = https.request(
              {
                signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
                hostname: "127.0.0.1",
                port: browserPort,
                servername: browserHost,
                ca: browserCA,
                path,
                method: options.method ?? "GET",
                headers: {
                  host: `${browserHost}:${browserPort}`,
                  ...(options.headers ?? {}),
                },
              },
              (response) => {
                let body = "";
                response.setEncoding("utf8");
                response.on("data", (chunk: string) => {
                  body += chunk;
                });
                response.on("error", reject);
                response.on("end", () =>
                  resolveRequest({
                    statusCode: response.statusCode,
                    headers: response.headers,
                    body,
                  }),
                );
              },
            );
            request.on("error", reject);
            request.end(options.body);
          });
        };
        assert.equal((await browserRequest("/console/")).statusCode, 200);
        const password = (
          await readFile(join(stateDirectory, "initial-admin-password"), "utf8")
        ).trim();
        const signedIn = await browserRequest("/api/auth/sign-in/email", {
          method: "POST",
          headers: {
            origin: `https://${browserHost}:${browserPort}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ email: "admin@development.openclaw.invalid", password }),
        });
        assert.equal(signedIn.statusCode, 200, "browser sign-in failed");
        const sessionCookie = signedIn.headers["set-cookie"]?.find((entry) =>
          /^(?:__Secure-)?openclaw_occ_shared\.session_token=[^;]+/.test(entry),
        );
        assert.ok(sessionCookie, "browser sign-in did not issue the expected session cookie");
        assert.ok(/;\s*Secure(?:;|$)/i.test(sessionCookie), "session cookie must be Secure");
        assert.ok(/;\s*HttpOnly(?:;|$)/i.test(sessionCookie), "session cookie must be HttpOnly");
        assert.ok(
          sessionCookie.toLowerCase().includes(`domain=${cluster}.oce.localhost`),
          "session cookie must be scoped to this installation",
        );

        // 4. Verify authenticated API readiness using the standalone occ binary from standaloneCwd.
        const clientEnv: NodeJS.ProcessEnv = {
          ...standaloneEnv,
          OCC_URL: `http://127.0.0.1:${apiPort}`,
          OCC_SERVICE_KEY_FILE: join(stateDirectory, "initial-admin-service-key.json"),
        };
        const namespacesOutput = await runCommand(
          standaloneOcc,
          ["namespace", "list", "--output", "json"],
          { cwd: standaloneCwd, env: clientEnv, signal, timeout: 60_000 },
        );
        const namespaceList = jsonArray(JSON.parse(namespacesOutput.stdout), "namespace list");
        const defaultNamespaceEntry = namespaceList.find((entry) => {
          const item = jsonRecord(entry);
          return item.name === "default" && item.status === "ready";
        });
        assert.ok(defaultNamespaceEntry, "expected ready default Namespace from standalone occ");
        const namespaceId = stringField(
          jsonRecord(defaultNamespaceEntry).id,
          "default namespace id",
        );

        // 5. Provision and deploy the Standard Codex Preset through the API.
        const serviceKey = stringField(
          jsonRecord(
            JSON.parse(
              await readFile(join(stateDirectory, "initial-admin-service-key.json"), "utf8"),
            ),
            "data",
          ).key,
          "service key",
        );
        const apiGet = async (path: string): Promise<Record<string, unknown>> => {
          const response = await browserRequest(path, {
            headers: { "x-api-key": serviceKey, "content-type": "application/json" },
          });
          assert.equal(
            response.statusCode,
            200,
            `Unexpected status ${response.statusCode} for ${path}`,
          );
          return jsonRecord(JSON.parse(response.body));
        };
        const apiPost = async (
          path: string,
          body: unknown,
          expectedStatus: number,
        ): Promise<Record<string, unknown>> => {
          const response = await browserRequest(path, {
            method: "POST",
            headers: { "x-api-key": serviceKey, "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          assert.equal(
            response.statusCode,
            expectedStatus,
            `Unexpected status ${response.statusCode} for POST ${path}`,
          );
          return jsonRecord(JSON.parse(response.body));
        };

        const presets = jsonArray(
          (await apiGet(`/namespaces/${namespaceId}/presets`)).data,
          "presets list",
        );
        const standardCodexSummary = presets.find(
          (entry) => jsonRecord(entry).name === "Standard Codex",
        );
        assert.ok(standardCodexSummary, "Standard Codex preset must be present");
        const presetId = stringField(
          jsonRecord(standardCodexSummary).id,
          "Standard Codex preset id",
        );
        const presetDetail = jsonRecord(
          await apiGet(`/namespaces/${namespaceId}/presets/${presetId}`),
          "data",
        );
        const template = validatePresetTemplate(presetDetail.template);
        const rendered = renderPresetTemplate(template, {
          name: "Standalone sandbox proof",
          model: "gpt-6-astra",
        });
        assert.ok(rendered.configuration, "Standard Codex preset must render configuration");
        const renderedValues = jsonRecord(rendered.configuration.values);
        const gatewayValues = jsonRecord(renderedValues, "gateway");
        const controlUiValues = jsonRecord(gatewayValues, "controlUi");
        controlUiValues.enabled = false;

        const source = await apiPost(
          `/namespaces/${namespaceId}/credential-sources`,
          {
            name: "Standalone sandbox proof",
            type: "static",
            secret: "synthetic-standalone-sandbox-key",
          },
          201,
        );
        const sourceId = stringField(jsonRecord(source, "data").id, "credential source id");
        const admitted = await apiPost(
          `/namespaces/${namespaceId}/agents/provision`,
          {
            development: true,
            requestId: `req_${randomUUID()}`,
            ...rendered.agent,
            harnessAuth: { method: "credential_source", sourceId },
            configuration: { kind: "agent", ...rendered.configuration },
          },
          202,
        );
        const provisioningUrl = stringField(
          jsonRecord(admitted, "data", "provisioning").url,
          "provisioning url",
        );
        const deadline = Date.now() + 300_000;
        let provisioned: Record<string, unknown> | undefined;
        while (Date.now() < deadline) {
          const observation = jsonRecord(await apiGet(provisioningUrl), "data");
          assert.notEqual(observation.status, "failed", "Agent provisioning failed");
          assert.notEqual(observation.status, "cancelled", "Agent provisioning was cancelled");
          if (observation.status === "succeeded") {
            provisioned = observation;
            break;
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
        }
        assert.ok(provisioned, "Agent provisioning did not complete");
        const agentId = stringField(provisioned.agentId, "agentId");
        const revisionId = stringField(provisioned.revisionId, "revisionId");

        let deployment: Record<string, unknown> | undefined;
        while (Date.now() < deadline) {
          const observation = jsonRecord(
            await apiGet(`/namespaces/${namespaceId}/agents/${agentId}/deployments/${revisionId}`),
            "data",
          );
          assert.notEqual(
            observation.status,
            "failed",
            `Agent deployment failed: ${JSON.stringify(observation.error)}`,
          );
          assert.notEqual(observation.status, "cancelled", "Agent deployment was cancelled");
          if (observation.status === "succeeded") {
            deployment = observation;
            break;
          }
          await new Promise((resolveWait) => setTimeout(resolveWait, 1_000));
        }
        assert.ok(deployment, "Agent deployment did not activate");
        t.diagnostic(
          `Standalone startup provider receipt: ${JSON.stringify(await provider.assertAnswered())}`,
        );

        // 6. Verify Codex seccomp profile on the Agent pod and run real workspace-write confinement exec.
        const agentPods = jsonArray(
          jsonRecord(
            JSON.parse(
              (
                await runCommand(
                  "kubectl",
                  [
                    ...kubeArgs,
                    "get",
                    "pods",
                    "--all-namespaces",
                    "-l",
                    `openclaw.dev/agent=${agentId},openclaw.dev/workload-role=agent`,
                    "-o",
                    "json",
                  ],
                  { cwd: standaloneCwd, env: standaloneEnv, signal, timeout: 60_000 },
                )
              ).stdout,
            ),
          ).items,
          "agent pods",
        );
        assert.equal(agentPods.length, 1, "expected the provisioned dedicated Codex Pod");
        const agentPod = jsonRecord(agentPods[0]);
        const agentPodNamespace = stringField(
          jsonRecord(agentPod, "metadata").namespace,
          "agent pod namespace",
        );
        const agentPodName = stringField(jsonRecord(agentPod, "metadata").name, "agent pod name");
        const containers = jsonArray(jsonRecord(agentPod, "spec").containers, "pod containers");
        const agentContainerEntry = containers.find((entry) => jsonRecord(entry).name === "agent");
        assert.ok(agentContainerEntry, "expected agent container in Codex Pod");
        const agentContainer = jsonRecord(agentContainerEntry);
        const containerSecurityContext = jsonRecord(agentContainer, "securityContext");
        const provenancePath = join(stateDirectory, "codex-seccomp-provenance.json");
        if (existsSync(provenancePath)) {
          const provenance = jsonRecord(JSON.parse(await readFile(provenancePath, "utf8")));
          const profileName = stringField(provenance.profileName, "seccomp provenance profileName");
          assert.match(
            profileName,
            /^openclaw\/codex-[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?-[a-f0-9]{64}\.json$/,
          );
          assert.deepEqual(containerSecurityContext.seccompProfile, {
            type: "Localhost",
            localhostProfile: profileName,
          });
          t.diagnostic(`Standalone Codex seccomp profile verified: Localhost (${profileName})`);
        } else {
          assert.equal(containerSecurityContext.seccompProfile, undefined);
          assert.equal(
            jsonRecord(agentPod, "spec", "securityContext", "seccompProfile").type,
            "RuntimeDefault",
          );
          t.diagnostic("Standalone Codex seccomp profile verified: RuntimeDefault");
        }

        const nonce = randomUUID();
        const outside = `/home/node/codex-sandbox-${nonce}`;
        const workspace = `/home/node/workspace/codex-sandbox-${nonce}`;
        const confinementScript = `set -eu; cd /home/node/workspace; echo outside > ${outside}; timeout 60s codex sandbox -c sandbox_mode="workspace-write" -c sandbox_workspace_write.network_access=false -- sh -c 'echo inside > ${workspace}; if echo escaped > ${outside}; then exit 70; fi'; test "$(cat ${workspace})" = inside; test "$(cat ${outside})" = outside; rm -f ${workspace} ${outside}`;
        await runCommand(
          "kubectl",
          [
            ...kubeArgs,
            "-n",
            agentPodNamespace,
            "exec",
            agentPodName,
            "-c",
            "agent",
            "--",
            "sh",
            "-c",
            confinementScript,
          ],
          { cwd: standaloneCwd, env: standaloneEnv, signal, timeout: 90_000 },
        );

        // 7. Run standalone `occ dev down` outside the checkout with stripped PATH and default XDG state.
        const stopped = await runCommand(standaloneOcc, ["dev", "down"], {
          cwd: standaloneCwd,
          env: standaloneEnv,
          signal,
          timeout: 300_000,
        });
        assert.match(
          stopped.stdout,
          new RegExp(`Stopped Kubernetes development stack ${cluster}\\.`),
        );
        assert.equal(
          existsSync(stateDirectory),
          false,
          `Standalone state directory ${stateDirectory} must be removed after occ dev down`,
        );
        const remainingClusters = await listK3dClusters(standaloneEnv, signal);
        assert.equal(
          remainingClusters.includes(cluster),
          false,
          `Owned k3d cluster ${cluster} must be deleted after occ dev down`,
        );
      },
    );
  },
);

test(
  "standalone occ dev cleans up owned state and cluster when OCI chart pull fails",
  {
    skip: skipReason,
    timeout: 600_000,
  },
  async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "oce-dev-up-standalone-oci-fail-")));
    await chmod(root, 0o700);
    const xdgStateHome = join(root, "xdg-state");
    await mkdir(xdgStateHome, { mode: 0o700 });
    await chmod(xdgStateHome, 0o700);
    const stateDirectory = join(xdgStateHome, "openclaw-enterprise", "dev");
    const standaloneCwd = join(root, "standalone-cwd");
    const isolatedBinDir = join(root, "isolated-bin");
    const standalonePathDir = join(root, "standalone-path");
    await Promise.all([
      mkdir(standaloneCwd, { mode: 0o700 }),
      mkdir(isolatedBinDir, { mode: 0o700 }),
    ]);
    await createRestrictedStandalonePath(standalonePathDir);

    const cluster = `occ-dev-oci-${randomUUID().slice(0, 8)}`;
    const dockerBin = process.env.OCC_TEST_DEV_UP_CONTAINER_ENGINE ?? "docker";
    t.after(async () => {
      try {
        const clusters = await listK3dClusters(process.env);
        if (clusters.includes(cluster)) {
          await runCommand("k3d", ["cluster", "delete", cluster], {
            cwd: repository,
            env: process.env,
            timeout: 180_000,
          });
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    // Resolve a real local tagless digest reference (pre-pulled in before()) so
    // standalone image inspection succeeds and startup reaches prepareDevelopmentChart.
    const inspected = await runCommand(
      dockerBin,
      ["image", "inspect", "--format", "{{json .RepoDigests}}", devUpUnrelatedImage],
      { cwd: repository, env: process.env, signal: t.signal, timeout: 30_000 },
    );
    const repoDigests = jsonArray(JSON.parse(inspected.stdout || "[]"), "RepoDigests");
    const localDigestImage = repoDigests.find(
      (entry): entry is string =>
        typeof entry === "string" && /^[^:@\s]+@sha256:[a-f0-9]{64}$/.test(entry),
    );
    assert.ok(
      localDigestImage,
      `Expected a tagless @sha256 RepoDigest for ${devUpUnrelatedImage}: ${inspected.stdout}`,
    );

    const standaloneOcc = join(isolatedBinDir, "occ");
    await buildStandaloneOcc(
      standaloneOcc,
      {
        controllerImage: localDigestImage,
        runtimeImage: localDigestImage,
        chartVersion: "0.0.1",
      },
      t.signal,
    );

    const [apiPort, kubernetesPort, browserPort, unusedChartPort] = await allocateDistinctPorts(4);
    assert.ok(apiPort && kubernetesPort && browserPort && unusedChartPort);
    const standaloneEnv = createStandaloneEnv({
      standalonePath: standalonePathDir,
      xdgStateHome,
      cluster,
      apiPort,
      browserPort,
      kubernetesPort,
      chartRef: `oci://127.0.0.1:${unusedChartPort}/openclaw-enterprise/chart`,
      chartVersion: "0.0.1",
      startupTimeoutSeconds: "60",
    });

    // prepareDevelopmentChart runs after exclusive state creation and before k3d
    // cluster creation: a failed OCI helm pull must remove <state>/chart, trigger
    // automatic rollback removing <state>, and leave no orphaned k3d cluster.
    await assert.rejects(
      runCommand(standaloneOcc, ["dev", "up"], {
        cwd: standaloneCwd,
        env: standaloneEnv,
        signal: t.signal,
        timeout: 120_000,
      }),
      (error: unknown) => {
        const stdout = ownField(error, "stdout");
        const stderr = ownField(error, "stderr");
        const out = typeof stdout === "string" ? stdout : "";
        const err = typeof stderr === "string" ? stderr : "";
        assert.match(err, /helm failed/i, `Expected Helm pull failure in stderr:\n${err}`);
        assert.match(
          `${out}\n${err}`,
          /connection refused|FetchReference|failed to (?:do request|perform)|connect:/i,
          `Expected unreachable OCI pull detail in output:\n${out}\n${err}`,
        );
        assert.match(
          out,
          /\[occ-dev-startup\] primary_stage=unknown cleanup_failed=false parent_context_done=false/,
          `Expected clean automatic rollback record in stdout:\n${out}`,
        );
        return true;
      },
    );

    assert.equal(
      existsSync(join(stateDirectory, "chart")),
      false,
      "Failed OCI chart pull must not leave <state>/chart behind",
    );
    assert.equal(
      existsSync(stateDirectory),
      false,
      "Failed OCI chart pull must automatically roll back and remove the owned state directory",
    );
    const clustersAfter = await listK3dClusters(standaloneEnv, t.signal);
    assert.equal(
      clustersAfter.includes(cluster),
      false,
      `Failed OCI chart pull must leave no orphaned k3d cluster ${cluster}`,
    );
  },
);
