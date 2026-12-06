import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, constants, readFileSync, writeFileSync } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, type TestContext } from "node:test";

import { commandPath, composeConfigurationProvider } from "./compose.ts";
import { DevUpImageArchives } from "./dev-up-image-archive.ts";
import {
  forwardedEnv,
  hold,
  projectOccCommand,
  runFake,
  writeExecutable,
  writeFakeCommand,
} from "./dev-up-commands.ts";
import {
  holdK3dCreate,
  kubernetesLifecycleCommand,
  parseDevUpResourceState,
} from "./dev-up-k3d-commands.ts";
import { bashString, startCommandServer, type CommandRequest } from "./fixture-command-server.ts";
import { temporaryDirectory } from "./temporary-directory.ts";
import { withoutShellStartup } from "./environment.ts";

const repository = fileURLToPath(new URL("../..", import.meta.url));
// Match generated bootstrap credentials in output without injecting a fixed key.
const serviceKey = /occ_[A-Za-z0-9_-]{43}/;
const defaultRuntimeImage = "openclaw-enterprise-runtime:quickstart";

// Callers isolate scenario environments in fixture.env and leave the parent PATH,
// cwd and provider executables unchanged. Reuse discovery, never scenario renders.
let configurationProvider: ReturnType<typeof composeConfigurationProvider> | undefined;
let cliBuild: Promise<string> | undefined;
let cliDirectory: string | undefined;
after(async () => {
  if (cliDirectory) {
    await rm(cliDirectory, { recursive: true, force: true });
  }
});

function developmentCli() {
  cliBuild ??= (async () => {
    const prepared = process.env.OCC_TEST_DEV_UP_CLI;
    if (prepared !== undefined) {
      assert.ok(isAbsolute(prepared), "OCC_TEST_DEV_UP_CLI must be an absolute path");
      assert.ok((await lstat(prepared)).isFile(), "OCC_TEST_DEV_UP_CLI must name a regular file");
      await access(prepared, constants.X_OK);
      return prepared;
    }
    const directory = await mkdtemp(join(tmpdir(), "openclaw-dev-cli-"));
    cliDirectory = directory;
    const executable = join(directory, "occ");
    const build = spawnSync("go", ["build", "-o", executable, "./cmd/occ"], {
      cwd: repository,
      encoding: "utf8",
      env: process.env,
    });
    assert.equal(
      build.status,
      0,
      build.stderr || build.error?.message || "could not build the dev-up CLI",
    );
    return executable;
  })();
  return cliBuild;
}

// The fake commands of each fixture: its options, the CLI it runs for `occ dev`, and
// whether prepareLifecycleCommands added the Kubernetes lifecycle commands.
type ContainerEngine = "docker" | "podman";
type StartupScenario =
  | "success"
  | "bootstrap-prepare-failed"
  | "bootstrap-failed"
  | "browser-proxy-exited"
  | "migrate-running"
  | "bootstrap-running"
  | "controller-unhealthy"
  | "browser-proxy-created"
  | "browser-proxy-and-worker-created"
  | "worker-exited"
  | "worker-timeout"
  | "api-unauthorized"
  | "api-mismatch"
  | "postgres-volume-exists"
  | "invalid-compose-yaml";
interface FixtureOptions {
  engine?: ContainerEngine;
  scenario?: StartupScenario;
  dockerAlias?: boolean;
  podmanDockerApi?: boolean;
  podmanJsonConfig?: boolean;
  podmanYamlConfig?: boolean;
  podmanSocketMissing?: boolean;
  dockerPlatformName?: string;
  macosPodmanMachine?: "rootful" | "rootless";
  containerConnection?: string;
  containerHost?: string;
}
type FakeState = {
  directory: string;
  engine: ContainerEngine;
  options: FixtureOptions;
  cli: string;
  lifecycle: boolean;
  podmanSocket: string;
  images: DevUpImageArchives;
  importedImages: Map<string, Map<string, string>>;
};
type Invocation = Omit<CommandRequest, "io">;
type EngineOutput = Pick<Parameters<typeof projectOccCommand>[2], "stdout" | "exit">;
type Fixture = Awaited<ReturnType<typeof createFixture>>;
const fakes = new WeakMap<
  Fixture,
  { state: FakeState; server: Awaited<ReturnType<typeof startCommandServer>> }
>();

function engineCommand(
  fake: FakeState,
  { args, env }: Invocation,
  { stdout, exit }: EngineOutput,
): string | void {
  const { engine, options } = fake;
  const podmanJsonConfig = options.podmanJsonConfig ?? false;
  const podmanDockerApi = options.podmanDockerApi ?? false;
  const log = env.DEV_UP_ENGINE_LOG;
  if (log) {
    appendFileSync(
      log,
      JSON.stringify({
        args,
        env: {
          OCC_DOCKER_RUNTIME_IMAGE: env.OCC_DOCKER_RUNTIME_IMAGE || "",
          OCC_DOCKER_GATEWAY_IMAGE: env.OCC_DOCKER_GATEWAY_IMAGE || "",
          OCC_DOCKER_AGENT_IMAGE: env.OCC_DOCKER_AGENT_IMAGE || "",
          PODMAN_COMPOSE_PROVIDER: env.PODMAN_COMPOSE_PROVIDER || "",
          OCC_CONTAINER_ENGINE_SOCKET: env.OCC_CONTAINER_ENGINE_SOCKET || "",
          OCC_DEVELOPMENT_TRUSTED_FORWARDER_CIDR: env.OCC_DEVELOPMENT_TRUSTED_FORWARDER_CIDR || "",
          CONTAINER_CONNECTION: env.CONTAINER_CONNECTION || "",
          OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE:
            env.OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE || "",
          OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE: env.OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE || "",
        },
      }) + "\n",
    );
  }
  const scenario = env.DEV_UP_FAKE_SCENARIO || "success";
  const composeCommandIndex = () =>
    args.findIndex(
      (arg, index) =>
        index > 0 && ["config", "build", "up", "ps", "cp", "exec", "down"].includes(arg),
    );
  // The real Compose renders the configuration, as this command's own child did: the
  // command runs it with its own environment and these overrides.
  const delegateComposeConfig = () => {
    const command = env.DEV_UP_REAL_COMPOSE_COMMAND;
    const prefix: unknown = JSON.parse(env.DEV_UP_REAL_COMPOSE_PREFIX || "[]");
    assert.ok(
      Array.isArray(prefix) &&
        prefix.every((word: unknown): word is string => typeof word === "string"),
      "expected an array of Compose command arguments",
    );
    const format = env.DEV_UP_REAL_COMPOSE_FORMAT;
    if (!command || !format) {
      return exit(99, "real Compose configuration provider is required");
    }
    const commandIndex = composeCommandIndex();
    const composeArgs = args.slice(1, commandIndex + 1).filter((arg, index, values) => {
      if (arg === "--format") {
        return false;
      }
      return index === 0 || values[index - 1] !== "--format";
    });
    const emitYaml =
      engine === "podman" && options.podmanYamlConfig === true && !args.includes("--quiet");
    if (format === "json" && !emitYaml) {
      composeArgs.push("--format", "json");
    }
    const assignments = [
      `PATH=${env.DEV_UP_REAL_PATH ? bashString(env.DEV_UP_REAL_PATH) : '"$PATH"'}`,
      "OPENAI_API_KEY=",
      ...["OCC_DOCKER_RUNTIME_IMAGE", "OCC_DOCKER_GATEWAY_IMAGE", "OCC_DOCKER_AGENT_IMAGE"].map(
        (name) => `${name}="\${${name}:-}"`,
      ),
    ].join(" ");
    const compose = [command, ...prefix, ...composeArgs].map(bashString).join(" ");
    const enter = env.DEV_UP_REPOSITORY
      ? `cd -- ${bashString(env.DEV_UP_REPOSITORY)} || exit 1; `
      : "";
    // Clear fake Podman provider/connection overrides so a podman-backed host `docker compose`
    // renders configuration directly instead of recursing into the fixture shim.
    const clearProvider = "unset PODMAN_COMPOSE_PROVIDER CONTAINER_CONNECTION CONTAINER_HOST; ";
    if (format === "json" || emitYaml) {
      return `${clearProvider}${enter}${assignments} exec ${compose}`;
    }
    if (!env.DEV_UP_REAL_YQ) {
      return exit(99, "yq is required for YAML Compose configuration");
    }
    return (
      `${clearProvider}${enter}__config=$(${assignments} ${compose}) || exit $?; ` +
      `printf '%s\\n' "$__config" | ${bashString(env.DEV_UP_REAL_YQ)} -o=json; exit $?`
    );
  };
  if (args[0] === "--version") {
    exit(0, engine === "podman" ? "podman version 6.1.0" : "Docker version 29.4.0");
  }
  if (args[0] === "version") {
    const platform = options.dockerPlatformName ?? "Docker Engine - Community";
    const server =
      engine === "docker"
        ? { Platform: { Name: platform }, Components: [{ Name: "Engine" }] }
        : {
            Platform: { Name: podmanDockerApi ? "linux/amd64/fedora-40" : "Podman Engine" },
            Components: podmanDockerApi
              ? [{ Name: "Podman Engine" }, { Name: "Engine" }]
              : [{ Name: "Podman Engine" }],
          };
    if (args.includes("{{json .Server}}") && (engine === "docker" || podmanDockerApi)) {
      stdout(JSON.stringify(server) + "\n");
    } else if (engine === "docker" || podmanDockerApi) {
      stdout(server.Platform.Name + "\n");
    } else {
      exit(1);
    }
    exit(0);
  }
  if (args[0] === "info") {
    if (engine === "podman" && args.includes("{{.DockerRootDir}}")) {
      if (podmanDockerApi) {
        stdout("/var/lib/containers/storage\n");
        exit(0);
      }
      exit(1);
    }
    if (engine === "podman") {
      stdout(`unix://${fake.podmanSocket}\n`);
    } else {
      stdout("29.4.0\n");
    }
    exit(0);
  }
  const macosPodmanMachine = options.macosPodmanMachine !== undefined;
  if (
    engine === "podman" &&
    args[0] === "system" &&
    args[1] === "connection" &&
    args[2] === "list" &&
    macosPodmanMachine
  ) {
    const rootful = options.macosPodmanMachine === "rootful";
    stdout(
      [
        `podman-machine-default|${rootful ? "false" : "true"}|true|ssh://core@127.0.0.1:54321/run/user/501/podman/podman.sock`,
        `podman-machine-default-root|${rootful ? "true" : "false"}|true|ssh://root@127.0.0.1:54321/run/podman/podman.sock`,
      ].join("\n") + "\n",
    );
    exit(0);
  }
  if (engine === "podman" && args[0] === "machine" && args[1] === "inspect" && macosPodmanMachine) {
    stdout("true\n");
    exit(0);
  }
  if (engine === "podman" && args[0] === "machine" && args[1] === "ssh" && macosPodmanMachine) {
    stdout("default via 192.168.127.1 dev eth0\n");
    exit(0);
  }
  if (args[0] === "image" && args[1] === "inspect") {
    exit(args[2] === defaultRuntimeImage ? 1 : 0);
  }
  if (args[0] === "build") {
    exit(0);
  }
  if (args[0] === "volume" && args[1] === "ls") {
    if (scenario === "postgres-volume-exists") {
      stdout("oce-dev-up-test_occ_postgres_data\n");
    }
    exit(0);
  }
  if (args[0] === "inspect") {
    stdout(JSON.stringify({ image: "bootstrap-image", user: "1000:1000" }));
    exit(0);
  }
  if (args[0] === "run") {
    if (args.includes("-p")) {
      stdout("[1000,1000]");
    }
    exit(0);
  }
  if (args[0] !== "compose") {
    exit(99, "unexpected " + engine + " command: " + args.join(" "));
  }
  if (args[1] === "version") {
    exit(0);
  }
  const commandIndex = composeCommandIndex();
  if (commandIndex === -1) {
    exit(99, "missing compose command");
  }
  const command = args[commandIndex];
  if (command === "config") {
    if (engine === "podman" && args.includes("--format") && !podmanJsonConfig) {
      exit(2, "podman-compose: error: unrecognized arguments: --format json");
    }
    if (engine === "podman" && scenario === "invalid-compose-yaml" && !args.includes("--quiet")) {
      stdout("services:\n  controller: [unclosed\n");
      exit(0);
    }
    return delegateComposeConfig();
  }
  if (command === "build") {
    exit(0);
  }
  if (
    command === "up" &&
    args.includes("--no-start") &&
    args.at(-1) === "bootstrap" &&
    scenario === "bootstrap-prepare-failed"
  ) {
    exit(42, "bootstrap preparation failed");
  }
  if (command === "up" || command === "down") {
    exit(0);
  }
  if (command === "ps") {
    const serviceNames = ["migrate", "bootstrap", "controller", "browser-proxy", "worker"];
    const psArgs = args.slice(commandIndex + 1);
    const positionalServices = [];
    for (let index = 0; index < psArgs.length; index += 1) {
      const token = psArgs[index];
      if (token === undefined) {
        continue;
      }
      if (token === "--format" || token === "-f") {
        index += 1;
        continue;
      }
      if (token.startsWith("-")) {
        continue;
      }
      positionalServices.push(token);
    }
    if (engine === "podman" && positionalServices.length > 0) {
      exit(2, "podman-compose: error: unrecognized arguments: " + positionalServices.join(" "));
    }
    if (args.includes("--quiet")) {
      if (engine === "podman") {
        stdout(serviceNames.map((service) => `${service}-container`).join("\n"));
      } else {
        stdout(`${positionalServices[0] ?? "bootstrap"}-container`);
      }
      exit(0);
    }
    const selected = positionalServices.at(-1);
    const requested =
      selected !== undefined && serviceNames.includes(selected) ? [selected] : serviceNames;
    const entries = requested.map((service) => {
      let serviceState = "running";
      let exitCode = 0;
      let health = "";
      if (service === "migrate" || service === "bootstrap") {
        serviceState = "exited";
      }
      if (service === "migrate" && scenario === "migrate-running") {
        serviceState = "running";
      }
      if (service === "bootstrap" && scenario === "bootstrap-running") {
        serviceState = "running";
      }
      if (service === "bootstrap" && scenario === "bootstrap-failed") {
        exitCode = 1;
      }
      if (service === "controller") {
        health = scenario === "controller-unhealthy" ? "starting" : "healthy";
      }
      if (service === "browser-proxy") {
        health = "healthy";
        if (scenario === "browser-proxy-exited") {
          serviceState = "exited";
          exitCode = 1;
          health = "";
        } else if (
          scenario === "browser-proxy-created" ||
          scenario === "browser-proxy-and-worker-created"
        ) {
          serviceState = "created";
          health = "";
        }
      }
      if (service === "worker" && scenario === "worker-exited") {
        serviceState = "exited";
        exitCode = 1;
      } else if (service === "worker" && scenario === "browser-proxy-and-worker-created") {
        serviceState = "created";
      }
      return {
        Service: service,
        State: serviceState,
        ExitCode: exitCode,
        Health: health,
        Labels: "com.docker.compose.service=" + service,
      };
    });
    if (engine === "podman") {
      stdout(
        JSON.stringify(
          entries.map((entry) => ({
            AutoRemove: false,
            Exited: entry.State !== "running",
            Id: entry.Service + "-container-id",
            Names: ["oce-dev-up-test_" + entry.Service + "_1"],
            State: entry.State,
            Status:
              entry.State === "running"
                ? "Up 5 seconds" + (entry.Health ? " (" + entry.Health + ")" : "")
                : "Exited (" + entry.ExitCode + ") 1 second ago",
            ExitCode: entry.ExitCode,
            Labels: {
              "com.docker.compose.project": "oce-dev-up-test",
              "com.docker.compose.service": entry.Service,
              "io.podman.compose.project": "oce-dev-up-test",
              "io.podman.compose.service": entry.Service,
            },
          })),
        ) + "\n",
      );
    } else {
      stdout(entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    }
    exit(0);
  }
  if (command === "exec") {
    exit(
      scenario === "worker-timeout" ? 42 : 0,
      scenario === "worker-timeout" ? "worker marker missing" : "",
    );
  }
  exit(99, "unhandled " + engine + " compose command: " + command);
}

// The engine, k3d, kubectl and helm after prepareLifecycleCommands: inert cluster and
// image commands over a resource state file, logged to SAFETY_LOG.
function lifecycleCommand(
  fake: FakeState,
  invocation: Invocation,
  io: EngineOutput,
): string | typeof hold | void {
  const { command, args, env, cwd } = invocation;
  const { stdout, exit } = io;
  const { engine } = fake;
  const scenario = env.DEV_UP_LIFECYCLE_SCENARIO;
  const statePath = env.DEV_UP_RESOURCE_STATE;
  if (holdK3dCreate(invocation, fake.directory)) {
    return hold;
  }
  assert.ok(statePath, "expected lifecycle resource state path");
  const state = parseDevUpResourceState(readFileSync(statePath, "utf8"));
  const save = () => writeFileSync(statePath, JSON.stringify(state));
  const output = (value: string) => stdout(value + "\n");
  const fail = (message: string): never => exit(77, message);
  assert.ok(env.SAFETY_LOG, "expected lifecycle safety log path");
  appendFileSync(
    env.SAFETY_LOG,
    JSON.stringify({
      command,
      args,
      dockerHost: env.DOCKER_HOST || "",
      dockerContext: env.DOCKER_CONTEXT || "",
    }) + "\n",
  );
  // Podman records an unqualified local name under the `localhost` registry; Docker
  // keeps it as written. A name whose first component already names a registry is left
  // alone by both engines.
  const recordedTag = (name: string) => {
    if (engine !== "podman") {
      return name;
    }
    const first = name.split("/", 1)[0] ?? name;
    // Only a first component before a slash can name a registry; a bare `name:tag`
    // carries its tag there and is still unqualified.
    const qualified =
      name.includes("/") && (first === "localhost" || first.includes(".") || first.includes(":"));
    return qualified ? name : "localhost/" + name;
  };
  // containerd stores whatever reference was imported, so the node inventory reflects the
  // same qualification the engine applied.
  const importedTag = (name: string) => {
    if (engine === "podman") {
      return recordedTag(name);
    }
    if (!name.includes("/")) {
      return "docker.io/library/" + name;
    }
    const first = name.split("/", 1)[0] ?? name;
    return first === "localhost" || first.includes(".") || first.includes(":")
      ? name
      : "docker.io/" + name;
  };
  if (command === engine) {
    if (
      args[0] === "version" ||
      (args[0] === "compose" && (args.includes("config") || args[1] === "version"))
    ) {
      return engineCommand(fake, invocation, io);
    }
    if (args[0] === "context" && args[1] === "show") {
      output("fixture-context");
    } else if (args[0] === "context" && args[1] === "inspect") {
      output(
        JSON.stringify([{ Endpoints: { docker: { Host: "unix:///fixture/owned-docker.sock" } } }]),
      );
    } else if (args[0] === "info" && args.includes("{{.Host.RemoteSocket.Path}}")) {
      output(fake.podmanSocket);
    }
    // Kubernetes endpoint discovery reads the whole inventory; a local service reports
    // the host socket directly.
    else if (engine === "podman" && args[0] === "info" && args.includes("json")) {
      output(
        JSON.stringify({
          host: {
            serviceIsRemote: false,
            remoteSocket: { path: "unix:///fixture/owned-podman.sock", exists: true },
          },
        }),
      );
    } else if (args[0] === "info") {
      output("/var/lib/docker");
    } else if (args[0] === "network" && args[1] === "inspect" && args[2] === "k3d-occ-dev-owned") {
      output(
        JSON.stringify([
          {
            Name: "k3d-occ-dev-owned",
            IPAM: {
              Config: [
                { Subnet: "fd00:42::/64" },
                { Subnet: "172.30.42.0/24", Gateway: "172.30.42.1" },
              ],
            },
          },
        ]),
      );
    } else if (args[0] === "network" && args[1] === "inspect") {
      if (!state.compose) {
        exit(1);
      }
      output(JSON.stringify([{ IPAM: { Config: [{ Subnet: "172.30.41.0/24" }] } }]));
    } else if (
      args[0] === "image" &&
      args[1] === "inspect" &&
      args.includes("{{json .RepoTags}}")
    ) {
      const image = args.at(-1);
      assert.ok(image !== undefined);
      output(JSON.stringify([recordedTag(image)]));
    } else if (args[0] === "image" && args[1] === "inspect" && args.includes("--format")) {
      const source = args.at(-1);
      const format = args[args.indexOf("--format") + 1];
      assert.ok(typeof source === "string" && typeof format === "string");
      assert.deepEqual(args, ["image", "inspect", "--format", format, source]);
      if (format === "{{.Id}}") {
        const id = fake.images.identity(
          source.startsWith("sha256:") ? source : recordedTag(source),
        );
        output(scenario === "invalid-image-identity" ? "invalid-image-id" : id);
      } else if (format === "{{.Os}}/{{.Architecture}}") {
        output(fake.images.platform(source));
      } else {
        fail("unexpected image inspection format: " + format);
      }
    } else if (args[0] === "image" && args[1] === "save") {
      const platform = args[2] === "--platform" ? ["--platform", "linux/amd64"] : [];
      assert.ok(platform.length === 0 || engine === "docker");
      const destination = args[args.indexOf("--output") + 1];
      const source = args.at(-1);
      assert.ok(typeof destination === "string" && typeof source === "string");
      assert.deepEqual(args, ["image", "save", ...platform, "--output", destination, source]);
      fake.images.save(
        source,
        resolve(cwd, destination),
        scenario === "image-archive-missing-config",
      );
    } else if (
      args[0] === "image" &&
      args[1] === "inspect" &&
      args[2] === "openclaw-enterprise-controller:kubernetes-quickstart" &&
      env.DEV_UP_EXISTING_CONTROLLER_IMAGE === "1"
    ) {
      // An existing controller image.
    } else if (
      args[0] === "image" &&
      args[1] === "inspect" &&
      args[2] === "openclaw-enterprise-runtime:kubernetes-quickstart" &&
      env.DEV_UP_EXISTING_RUNTIME_IMAGE === "1"
    ) {
      // An existing runtime image.
    } else if (["volume", "network", "image"].includes(args[0] ?? "") && args[1] === "inspect") {
      exit(1);
    } else if (
      args[0] === "ps" &&
      args[1] === "--format" &&
      scenario === "docker-stack-holds-api-port"
    ) {
      // The default Docker-compatible stack's controller still publishes the API port.
      output(
        [
          "openclaw-enterprise-development-controller-1",
          `127.0.0.1:${env.OPENCLAW_DEV_PORT}->3000/tcp`,
          "com.docker.compose.project=openclaw-enterprise-development,com.docker.compose.service=controller",
        ].join("\t"),
      );
    } else if (
      args[0] === "ps" &&
      args.some((arg) => arg.startsWith("label=com.docker.compose.service="))
    ) {
      if (state.compose) {
        const serviceLabel = args.find((arg) =>
          arg.startsWith("label=com.docker.compose.service="),
        );
        assert.ok(serviceLabel !== undefined);
        output(serviceLabel.split("=").at(-1) + "-container-id");
      }
    } else if (args[0] === "compose" && args.includes("--quiet") && args.at(-1) === "bootstrap") {
      output("bootstrap-container-id");
    } else if (args[0] === "run" && args.includes("-p")) {
      output("[1000,1000]");
    } else if (args[0] === "run" && args.includes("CHOWN")) {
      // This command fixture covers launcher lifecycle, not filesystem custody.
      // The real Compose QA workflow exercises the non-root TLS reader.
    } else if (
      args[0] === "ps" ||
      (["volume", "network"].includes(args[0] ?? "") && args[1] === "ls") ||
      args[0] === "build" ||
      args[0] === "pull" ||
      args[0] === "tag" ||
      (args[0] === "image" && args[1] === "rm")
    ) {
      // Inert.
    } else if (args[0] === "inspect") {
      if (args.includes("{{.State.Status}}")) {
        output("exited");
      } else if (args.includes("{{.State.ExitCode}}")) {
        output("0");
      } else if (
        ["browser-proxy-container-id", "bootstrap-container-id"].includes(args.at(-1) ?? "")
      ) {
        output(JSON.stringify({ image: "sha256:" + "a".repeat(64), user: "node" }));
      } else {
        fail("unexpected inspect: " + args.join(" "));
      }
    } else if (args[0] === "exec" && args[1]?.endsWith("-server-0") && args[2] === "nslookup") {
      // The launcher checks the new node's resolver before any image pull.
      if (scenario === "node-dns-refused") {
        fail(
          ";; connection timed out; no servers could be reached\nnslookup: write to '172.30.42.1': Connection refused",
        );
      }
      output("Name:\tregistry-1.docker.io\nAddress: 192.0.2.10");
    } else if (
      args[0] === "exec" &&
      args[1]?.endsWith("-server-0") &&
      args.slice(2, 5).join(" ") === "ip route get"
    ) {
      // The k3d API server reaches local Pods over the node's cni0 bridge.
      output(args[5] + " dev cni0 src 10.42.0.1 uid 0\n    cache");
    } else if (args[0] === "exec" && args.includes("images")) {
      if (args.includes("list")) {
        // Preserve the separate released OpenShell fixtures. Local build images
        // appear only after the prepared archive has reached this node.
        const inventory = new Map(
          (
            [
              ["openclaw-development/import-b9b4e5950649:occ-dev-owned", "c".repeat(64)],
              [
                "openclaw-development/openshell-gateway:occ-dev-owned",
                "bd9d96fe8c9dd178028e74a99f9212fc00098123bae238a25d340ad9426b646e",
              ],
              [
                "openclaw-development/openshell-sandbox:occ-dev-owned",
                "bb4acf54be4389e49bd51da83d6dbbd2c37e4ef889fc8e5b961f57179b7a77ae",
              ],
              [
                "openclaw-development/openshell-supervisor:occ-dev-owned",
                "32be028b0d174e7e2144d3c373ff7b377110f2ed6456c51a2fbd0d66f5365820",
              ],
            ] satisfies [string, string][]
          ).map(([name, digest]) => [importedTag(name), "sha256:" + digest]),
        );
        const node = args[1];
        assert.ok(node);
        for (const [name, digest] of fake.importedImages.get(node) ?? []) {
          inventory.set(name, digest);
        }
        output(
          [...inventory]
            .map(([name, digest]) => name + " application/vnd.oci.image.manifest.v1+json " + digest)
            .join("\n"),
        );
      }
    } else if (args[0] === "compose") {
      if (args.includes("up")) {
        state.compose = true;
        save();
        if (scenario === "compose-up-failed") {
          fail("partial compose startup");
        }
      } else if (args.includes("down")) {
        if (scenario === "compose-down-failed") {
          fail("compose cleanup unavailable");
        }
        state.compose = false;
        save();
      } else if (args.includes("ps")) {
        output(args.at(-1) + "-container-id");
      } else if (
        !args.includes("build") &&
        !args.includes("exec") &&
        !args.includes("logs") &&
        !args.includes("stop")
      ) {
        fail("unexpected compose: " + args.join(" "));
      }
    } else {
      fail("unexpected " + engine + ": " + args.join(" "));
    }
  } else if (command === "k3d" && args[0] === "image") {
    const archive = args[4];
    const cluster = args[6];
    assert.ok(typeof archive === "string" && typeof cluster === "string");
    assert.deepEqual(args, ["image", "import", "--mode", "direct", archive, "-c", cluster]);
    assert.ok(state.clusters.includes(cluster), "Image imports must target an existing cluster");
    const imported = fake.images.imported(resolve(cwd, archive));
    const node = "k3d-" + cluster + "-server-0";
    let inventory = fake.importedImages.get(node);
    if (!inventory) {
      inventory = new Map();
      fake.importedImages.set(node, inventory);
    }
    inventory.set(importedTag(imported.name), imported.digest);
  } else if (command === "k3d" || command === "kubectl" || command === "helm") {
    const result = kubernetesLifecycleCommand(command, {
      args,
      scenario,
      state,
      save,
      output,
      fail,
    });
    if (command === "k3d" && args[0] === "cluster" && args[1] === "delete") {
      fake.importedImages.delete("k3d-" + args[2] + "-server-0");
    }
    return result;
  }
}

function fakeCommand(fake: FakeState, invocation: Invocation, io: CommandRequest["io"]) {
  const { command } = invocation;
  return runFake(io, async (output) => {
    if (fake.lifecycle && [fake.engine, "k3d", "kubectl", "helm"].includes(command)) {
      return lifecycleCommand(fake, invocation, output);
    }
    if (command === fake.engine) {
      return engineCommand(fake, invocation, output);
    }
    if (command === "occ") {
      return projectOccCommand(fake, invocation, output);
    }
    if (command === "uname") {
      output.stdout(`${fake.options.macosPodmanMachine === undefined ? "Linux" : "Darwin"}\n`);
      return;
    }
    throw new Error("Unexpected external command: " + command);
  });
}

async function createFixture(t: TestContext, options: FixtureOptions = {}) {
  const directory = await realpath(await temporaryDirectory(t, "openclaw-dev-up-"));

  const fixtureRepository = join(directory, "repository");
  await mkdir(join(fixtureRepository, "scripts"), { recursive: true });
  await mkdir(join(fixtureRepository, "bin"), { recursive: true });
  await mkdir(join(fixtureRepository, "deploy/runtime"), { recursive: true });
  await copyFile(
    join(repository, "deploy/runtime/openclaw-source.json"),
    join(fixtureRepository, "deploy/runtime/openclaw-source.json"),
  );
  for (const script of ["dev-up", "dev-down"]) {
    const destination = join(fixtureRepository, "scripts", script);
    await copyFile(join(repository, "scripts", script), destination);
    await chmod(destination, 0o755);
  }
  // Real dev commands discover the disposable source root before selecting its CLI.
  for (const source of [
    "go.mod",
    "compose.yaml",
    "compose.podman.yaml",
    "compose.native-admin.yaml",
    "compose.postgres.yaml",
    "compose.kubernetes.yaml",
    "migrations",
  ]) {
    await symlink(join(repository, source), join(fixtureRepository, source));
  }

  const bin = join(directory, "bin");
  await mkdir(bin);
  const engine = options.engine ?? "docker";
  const engineLog = join(directory, `${engine}.log`);
  const provider = (configurationProvider ??= composeConfigurationProvider());
  const cli = await developmentCli();
  let podmanSocket = "/run/user/501/podman/podman.sock";
  if (engine === "podman" && options.macosPodmanMachine === undefined) {
    podmanSocket = join(directory, "podman.sock");
    if (options.podmanSocketMissing !== true) {
      const socketServer = createServer();
      await new Promise<void>((resolveListen, rejectListen) => {
        socketServer.once("error", rejectListen);
        socketServer.listen(podmanSocket, () => {
          socketServer.off("error", rejectListen);
          resolveListen();
        });
      });
      t.after(
        () =>
          new Promise<void>((resolveClose) => {
            socketServer.close(() => resolveClose());
          }),
      );
    }
  }
  const state: FakeState = {
    directory,
    engine,
    options,
    cli,
    lifecycle: false,
    podmanSocket,
    images: new DevUpImageArchives(),
    importedImages: new Map(),
  };
  const server = await startCommandServer({
    forwardedEnv,
    handle: ({ io, ...invocation }) => fakeCommand(state, invocation, io),
  });
  t.after(() => server.close());
  const fake = { state, server };

  if (engine === "podman") {
    for (const command of [
      "bash",
      "cat",
      "chmod",
      "dirname",
      "mktemp",
      "python3",
      "rm",
      "rmdir",
      "sed",
      "sleep",
    ]) {
      const target = commandPath(command);
      assert.ok(target, `${command} must be available for the isolated Podman fixture`);
      await symlink(target, join(bin, command));
    }
  }

  await writeFakeCommand(fake, join(bin, engine), engine);
  if (engine === "podman" && options.dockerAlias === true) {
    await symlink("podman", join(bin, "docker"));
  }
  if (engine === "podman") {
    await writeFakeCommand(fake, join(bin, "uname"), "uname");
    await symlink("podman", join(bin, "podman-compose"));
  }
  await writeFakeCommand(fake, join(fixtureRepository, "bin", "occ"), "occ");
  await writeExecutable(
    join(bin, "occ"),
    `#!/bin/sh
echo "dev-up invoked occ from PATH instead of the project bin directory" >&2
exit 86
`,
  );

  const emptyEnv = join(directory, "empty.env");
  await writeFile(
    emptyEnv,
    [
      "OPENAI_API_KEY=",
      "OCC_DOCKER_RUNTIME_IMAGE=",
      "OCC_DOCKER_GATEWAY_IMAGE=",
      "OCC_DOCKER_AGENT_IMAGE=",
      "",
    ].join("\n"),
  );
  const dockerLog = engine === "docker" ? engineLog : join(directory, "docker.log");
  const podmanLog = engine === "podman" ? engineLog : join(directory, "podman.log");
  const occLog = join(directory, "occ.log");
  // Settings exported in the caller's shell would override the defaults the
  // tests assert (for example OCC_DEVELOPMENT_K3S_IMAGE's +v1.35 channel).
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("OCC_DEVELOPMENT_") && key !== "OCC_TEST_DEV_UP_CLI",
    ),
  );
  const env = withoutShellStartup({
    ...inherited,
    TMPDIR: directory,
    PATH: engine === "podman" ? bin : `${bin}${delimiter}${process.env.PATH ?? ""}`,
    OPENAI_API_KEY: "",
    OCC_DEVELOPMENT_COMPUTE_DRIVER: "docker",
    OCC_DOCKER_RUNTIME_IMAGE: "",
    OCC_DOCKER_GATEWAY_IMAGE: "",
    OCC_DOCKER_AGENT_IMAGE: "",
    OCC_DEVELOPMENT_TRUSTED_FORWARDER_CIDR: "",
    CONTAINER_CONNECTION: options.containerConnection ?? "",
    CONTAINER_HOST: options.containerHost ?? "",
    DEV_UP_ENGINE_LOG: engineLog,
    DEV_UP_OCC_LOG: occLog,
    DEV_UP_FAKE_SCENARIO: options.scenario ?? "success",
    DEV_UP_REAL_COMPOSE_COMMAND: provider.command,
    DEV_UP_REAL_COMPOSE_PREFIX: JSON.stringify(provider.prefix),
    DEV_UP_REAL_COMPOSE_FORMAT: provider.format,
    DEV_UP_REAL_YQ: provider.format === "yaml" ? provider.yq : "",
    DEV_UP_REAL_PATH: process.env.PATH ?? "",
    DEV_UP_REPOSITORY: repository,
    DEV_UP_FIXTURE_REPOSITORY: fixtureRepository,
  });

  const fixture = {
    directory,
    cli,
    fixtureRepository,
    occCli: join(fixtureRepository, "bin", "occ"),
    emptyEnv,
    dockerLog,
    podmanLog,
    podmanSocket,
    occLog,
    env,
  };
  fakes.set(fixture, fake);
  return fixture;
}

// Only external engine and cluster commands are inert. Configuration rendering,
// selection, state ownership, rollback, and authenticated HTTP use the real code.
type LifecycleScenario =
  | "success"
  | "cancelled-creation"
  | "docker-stack-holds-api-port"
  | "node-dns-refused"
  | "compose-up-failed"
  | "compose-down-failed"
  | "cluster-create-rolled-back"
  | "cluster-create-failed"
  | "cluster-delete-failed"
  | "readiness-blocked"
  | "api-unauthorized"
  | "api-mismatch"
  | "invalid-image-identity"
  | "image-archive-missing-config";
async function prepareLifecycleCommands(
  fixture: Fixture,
  scenario: LifecycleScenario = "success",
  options: { engine?: ContainerEngine } = {},
) {
  const engine = options.engine ?? "docker";
  const bin = join(fixture.directory, "bin");
  // Isolate the launcher contract; real sandbox enforcement is covered by the
  // real-cluster lifecycle suite, not this external-command fixture.
  await writeFile(
    join(fixture.fixtureRepository, "scripts", "prepare-development-codex-seccomp.ts"),
    'process.stdout.write(JSON.stringify({ mode: "RuntimeDefault", profileName: "" }));\n',
  );
  fixture.env.SAFETY_LOG = join(fixture.directory, "lifecycle.log");
  fixture.env.DEV_UP_RESOURCE_STATE = join(fixture.directory, "resources.json");
  fixture.env.DEV_UP_LIFECYCLE_SCENARIO = scenario;
  fixture.env.OCC_DEVELOPMENT_CONTAINER_ENGINE = engine;
  fixture.env.OCC_DEVELOPMENT_KUBERNETES_CLUSTER = "occ-dev-owned";
  fixture.env.OCC_DEVELOPMENT_COMPOSE_PROJECT = "owned-kubernetes";
  fixture.env.OCC_DEVELOPMENT_STATE_DIRECTORY = join(fixture.directory, "kubernetes state");
  fixture.env.OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS = "1";
  fixture.env.DOCKER_HOST = "unix:///fixture/owned-docker.sock";
  const openShellChart = join(fixture.directory, "openshell-chart.tgz");
  const openShellWorkspaceChart = join(fixture.directory, "openshell-workspace-chart.tgz");
  const agentSandboxManifest = join(fixture.directory, "agent-sandbox.yaml");
  await writeFile(openShellChart, "fixture OpenShell chart\n", { mode: 0o600 });
  await writeFile(openShellWorkspaceChart, "fixture OpenShell workspace chart\n", { mode: 0o600 });
  await writeFile(agentSandboxManifest, "fixture Agent Sandbox manifest\n", { mode: 0o600 });
  fixture.env.OCC_DEVELOPMENT_OPENSHELL_HELM_CHART = openShellChart;
  fixture.env.OCC_DEVELOPMENT_OPENSHELL_WORKSPACE_HELM_CHART = openShellWorkspaceChart;
  fixture.env.OCC_DEVELOPMENT_OPENSHELL_AGENT_SANDBOX_MANIFEST = agentSandboxManifest;
  delete fixture.env.DOCKER_CONTEXT;
  await writeFile(
    fixture.env.DEV_UP_RESOURCE_STATE,
    JSON.stringify({ clusters: ["occ-dev-unrelated"], compose: false }),
  );
  const fake = fakes.get(fixture);
  assert.ok(fake, "expected a registered dev-up fixture");
  assert.equal(engine, fake.state.engine, "the lifecycle commands use the fixture's engine");
  fake.state.lifecycle = true;
  for (const command of ["k3d", "kubectl", "helm"]) {
    await writeFakeCommand(fake, join(bin, command), command);
  }
}

async function writeOverride(
  fixture: Pick<Fixture, "directory">,
  name: string,
  lines: readonly string[],
) {
  const path = join(fixture.directory, name);
  await writeFile(path, [...lines, ""].join("\n"));
  return path;
}

async function customRuntimeOverride(fixture: Pick<Fixture, "directory">) {
  return writeOverride(fixture, "compose.custom-runtime.yaml", [
    "services:",
    "  worker:",
    "    environment:",
    "      OCC_DOCKER_RUNTIME_IMAGE: custom-runtime:local",
    '      OCC_DOCKER_GATEWAY_IMAGE: ""',
    '      OCC_DOCKER_AGENT_IMAGE: ""',
  ]);
}

async function perImageOverride(fixture: Pick<Fixture, "directory">) {
  return writeOverride(fixture, "compose.per-image.yaml", [
    "services:",
    "  worker:",
    "    environment:",
    "      OCC_DOCKER_RUNTIME_IMAGE: shared-runtime:local",
    "      OCC_DOCKER_GATEWAY_IMAGE: custom-gateway:local",
    '      OCC_DOCKER_AGENT_IMAGE: ""',
  ]);
}

async function publicControllerOverride(fixture: Pick<Fixture, "directory">) {
  return writeOverride(fixture, "compose.public-controller.yaml", [
    "services:",
    "  controller:",
    "    ports:",
    '      - "0.0.0.0:3999:3000"',
  ]);
}

export {
  createFixture,
  customRuntimeOverride,
  defaultRuntimeImage,
  perImageOverride,
  prepareLifecycleCommands,
  publicControllerOverride,
  serviceKey,
};
