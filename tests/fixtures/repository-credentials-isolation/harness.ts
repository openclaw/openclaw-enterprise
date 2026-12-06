import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  SessionStatus,
  ShutdownSummary,
} from "../../../apps/controller/src/drivers/repo/access/service-contracts.ts";
import { run as runCommand } from "../repository-credentials/process.ts";
import { loadGitHubRepositoryRegistry } from "../../../apps/controller/src/composition/repository-credentials/registry.ts";
import { resolveGitHubRepositoryBinding } from "../../../apps/controller/src/drivers/repo/github/access/registry.ts";
import { createRegistryMaterial } from "../repository-credentials/registry/material.ts";
import { createResourceScope } from "../repository-credentials/resources.ts";
import { startReceiptRecorder } from "../repository-credentials/receipt-state.ts";
import { startPreparedGitFixtureOwner } from "../repository-credentials/service-resources.ts";
import { forwardWork, ownedNetwork } from "./ownership.ts";
import type { AgentSnapshot } from "./probe.ts";
import type { ProviderReport } from "./provider.ts";

type CommandOptions = Parameters<typeof runCommand>[2];

type DockerMount = { Type: string; Source: string; Destination: string; RW: boolean };
type DockerContainer = {
  Image: string;
  Mounts: DockerMount[];
  Path: string;
  Args: string[];
  State: { Running: boolean };
};
type DockerState = {
  Status: string;
  StartedAt: string;
  FinishedAt: string;
  ExitCode: number;
  OOMKilled: boolean;
};

type ServiceOutput = { event: "shutdown" } & ShutdownSummary;

const fixtureRoot = fileURLToPath(new URL("../", import.meta.url));
const gateway = "https://credentials.example.test";
const repository = "fixture/repository";
const mount = (source: string, target: string, readonly = true) => [
  "--mount",
  `type=bind,src=${source},dst=${target}${readonly ? ",readonly" : ""}`,
];
function assertNoSecrets(surface: string, secrets: string[]) {
  // Never put either the inspected surface or a secret in an assertion value.
  assert.ok(
    secrets.every((secret) => !surface.includes(secret)),
    "provider or sibling credential leaked into Agent surfaces",
  );
}

async function pushFeatureBranch(
  client: (command: string, args: string[]) => ReturnType<typeof runCommand>,
) {
  const git = (args: string[]) => client("git", ["-C", "/workspace/repository", ...args]);
  await git(["fetch", "origin"]);
  await git(["switch", "existing-branch"]);
  await git(["switch", "-c", "isolation-feature"]);
  await git([
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "Separate container qualification",
  ]);
  const head = (await git(["rev-parse", "HEAD"])).stdout.trim();
  await git(["push", "origin", "HEAD:refs/heads/isolation-feature"]);
  return head;
}

export async function qualifyIsolation(
  t: TestContext,
  { serviceImage, clientImage }: { serviceImage: string; clientImage: string },
) {
  const work = forwardWork(t.signal);
  const run = work.command;
  const docker = (args: string[], options?: CommandOptions) => run("docker", args, options);
  const eventually = work.eventually;
  const waitForPath = (path: string) =>
    eventually(async () => {
      try {
        return await lstat(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return false;
        }
        throw error;
      }
    });
  async function inspect(name: string) {
    const [container] = JSON.parse((await docker(["inspect", name])).stdout) as DockerContainer[];
    assert.ok(container, "container inspection must return the named container");
    return container;
  }
  async function imageId(reference: string) {
    if (reference.startsWith("-")) {
      throw new Error("invalid image reference");
    }
    const [image] = JSON.parse((await docker(["image", "inspect", reference])).stdout) as {
      Id: string;
    }[];
    assert.ok(image, "image inspection must return the selected image");
    assert.match(image.Id, /^sha256:[a-f0-9]{64}$/);
    return image.Id;
  }
  let cleanup: () => Promise<void> = async () => {};
  t.after(async () => {
    // Node's timeout runs hooks while the async body can still be awaiting I/O.
    // Stop admission, cancel subprocess groups, and join before removing inputs.
    await work.stop();
    await Promise.allSettled([body]);
    await cleanup();
  });
  const body = (async () => {
    const serviceId = await imageId(serviceImage);
    const clientId = await imageId(clientImage);
    assert.notEqual(serviceId, clientId, "qualification requires separate delivered images");
    const directory = await mkdtemp(join(tmpdir(), "credential-isolation-"));
    const prefix = `credential-isolation-${randomUUID()}`;
    const names = {
      provider: `${prefix}-provider`,
      service: `${prefix}-service`,
      agent: `${prefix}-agent`,
      operator: `${prefix}-operator`,
    };
    const network = `${prefix}-network`;
    const inputs = join(directory, "inputs");
    const state = join(directory, "state");
    const control = join(directory, "control");
    const sessions = join(directory, "sessions");
    const workspace = join(directory, "workspace");
    const session = join(sessions, "selected");
    const worker = createResourceScope();
    const owned = ownedNetwork(network, prefix, docker);
    const created = new Set<string>();
    let serviceStopped = false;
    const failures: string[] = [];
    const clientOutputs: string[] = [];

    // One teardown owner keeps the provider alive through service retirement,
    // including failures before the explicit close/shutdown assertions below.
    cleanup = async () => {
      const cleanupSignal = AbortSignal.timeout(60000);
      const docker = (args: string[], options?: CommandOptions) =>
        runCommand("docker", args, {
          ...options,
          timeout: options?.timeout ?? 5000,
          signal: cleanupSignal,
        });
      async function remove(name: string, grace: number) {
        if (!created.has(name)) {
          return;
        }
        const stopped = await docker(["stop", "--time", String(grace), name], {
          timeout: (grace + 5) * 1000,
          allowFailure: true,
        }).catch(() => undefined);
        if (!stopped || stopped.code !== 0) {
          failures.push(`container-stop-failed:${name}`);
        }
        const removed = await docker(["rm", "--force", name], {
          timeout: 5000,
          allowFailure: true,
        }).catch(() => undefined);
        if (!removed || removed.code !== 0) {
          failures.push(`container-remove-failed:${name}`);
        }
      }
      await remove(names.agent, 1);
      await remove(names.operator, 1);
      await remove(names.service, serviceStopped ? 1 : 10);
      await worker.close().catch(() => failures.push("worker-fixture-cleanup-failed"));
      await remove(names.provider, 4);
      await owned
        .remove(docker, cleanupSignal)
        .catch(() => failures.push(`network-cleanup-unresolved:${network}`));
      await rm(directory, { recursive: true, force: true });
      assert.deepEqual(failures, [], "all owned Docker resources must be removed");
    };
    for (const path of [inputs, state, control, sessions, workspace]) {
      work.check();
      await mkdir(path, { mode: 0o700 });
    }
    await run("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      join(inputs, "tls.key"),
      "-out",
      join(inputs, "tls.crt"),
      "-days",
      "2",
      "-subj",
      "/CN=credentials.example.test",
      "-addext",
      "subjectAltName=DNS:credentials.example.test,DNS:github.com,IP:127.0.0.1",
    ]);
    await chmod(join(inputs, "tls.key"), 0o600);
    await chmod(join(inputs, "tls.crt"), 0o644);
    assert.ok(process.getuid && process.getgid, "isolation requires a POSIX user");
    const user = `${process.getuid()}:${process.getgid()}`;
    const common = [
      "--user",
      user,
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--tmpfs",
      "/tmp:mode=1777,size=32m",
    ];
    const listener = ["--sysctl", "net.ipv4.ip_unprivileged_port_start=0"];
    await owned.create();
    const [networkDetails] = JSON.parse((await docker(["network", "inspect", network])).stdout) as {
      Internal: boolean;
    }[];
    assert.equal(networkDetails?.Internal, true);
    async function start(name: string, args: string[]) {
      work.check();
      created.add(name);
      await docker(["run", "--detach", "--name", name, ...common, ...args]);
    }
    // Only the controlled Worker and Git origin share the synthetic installation token.
    // The broker must ask the Worker for it over the private socket for each exchange.
    const token = `ghs_${randomBytes(18).toString("hex")}`;
    await writeFile(join(state, "token"), token, { mode: 0o600 });
    await start(names.provider, [
      ...listener,
      "--network",
      network,
      "--network-alias",
      "github.com",
      ...mount(inputs, "/inputs"),
      ...mount(state, "/state", false),
      ...mount(join(fixtureRoot, "repository-credentials"), "/fixtures/repository-credentials"),
      ...mount(
        join(fixtureRoot, "repository-credentials-isolation"),
        "/fixtures/repository-credentials-isolation",
      ),
      "--entrypoint",
      "node",
      clientId,
      "/fixtures/repository-credentials-isolation/provider.ts",
    ]);
    async function report(): Promise<ProviderReport | undefined> {
      try {
        return JSON.parse(await readFile(join(state, "report.json"), "utf8")) as ProviderReport;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return undefined;
        }
        throw error;
      }
    }
    await eventually(async () => (await report())?.ready);
    const sessionSeconds = 3600;
    const namespaceId = "isolation";
    const backendId = "github-isolation-fixture";
    const { registryFile } = await createRegistryMaterial(worker, {
      backendId,
      namespaceId,
      maximumDurationSeconds: sessionSeconds,
      definitions: [
        {
          repositoryRef: "selected",
          repositoryId: "73",
          repository,
          pushRefAllowlist: ["refs/heads/isolation-feature"],
        },
        { repositoryRef: "sibling", repositoryId: "74", repository: "fixture/sibling" },
      ],
    });
    await copyFile(registryFile, join(inputs, "registry.json"));
    const registry = await loadGitHubRepositoryRegistry(registryFile, backendId);
    await startReceiptRecorder(worker, control);
    let permits = 0;
    await startPreparedGitFixtureOwner(worker, join(control, "prepared-git-use.sock"), token, {
      beforeUse: async () => {
        permits++;
      },
    });
    const configuration = {
      gateway: {
        publicOrigin: gateway,
        listen: "0.0.0.0:443",
        controlSocket: "/run/repository-control/control.sock",
        tlsCertFile: "/run/repository-credentials/tls.crt",
        tlsKeyFile: "/run/repository-credentials/tls.key",
      },
      sessionPolicy: {
        maximumDurationSeconds: sessionSeconds,
        defaultProfile: "git-write",
        allowedProfiles: ["git-write"],
      },
      limits: { shutdownGraceMs: 5000, gitPushInputBytes: 67108864 },
      backend: {
        kind: "github-prepared-git-registry",
        backendId,
        registryFile: "/run/repository-credentials/registry.json",
      },
    };
    work.check();
    await writeFile(join(inputs, "config.json"), JSON.stringify(configuration), { mode: 0o600 });
    await start(names.service, [
      ...listener,
      "--network",
      network,
      "--network-alias",
      "credentials.example.test",
      ...mount(inputs, "/run/repository-credentials"),
      ...mount(control, "/run/repository-control", false),
      "--env",
      "NODE_EXTRA_CA_CERTS=/run/repository-credentials/tls.crt",
      serviceId,
      "--config",
      "/run/repository-credentials/config.json",
    ]);
    await waitForPath(join(control, "control.sock"));

    async function containerState(name: string, since: number) {
      // Docker state only: never the container's output or arguments, which can carry credentials.
      const offset = (time: string | undefined) =>
        time && !time.startsWith("0001-") ? `+${Date.parse(time) - since} ms` : "never";
      try {
        const inspected = await runCommand("docker", [
          "inspect",
          "--type",
          "container",
          "--format",
          "{{json .State}}",
          name,
        ]);
        const state = JSON.parse(inspected.stdout) as DockerState;
        return `container ${state.Status}, started ${offset(state.StartedAt)}, finished ${offset(state.FinishedAt)}, exit ${state.ExitCode}, oom ${state.OOMKilled}`;
      } catch {
        return "container state unavailable";
      }
    }
    // Exercise a public CA saved with a UTF-8 BOM. The operator must publish
    // plain PEM for Git while the broker serves its original certificate.
    const cert = await readFile(join(inputs, "tls.crt"), "utf8");
    await writeFile(join(sessions, "public-ca.pem"), `\uFEFF${cert}`, { mode: 0o600 });
    async function operator(operation: "open" | "close" | "status", args: string[]) {
      // Only the trusted operator mounts the parent holding all sessions.
      work.check();
      created.add(names.operator);
      const called = Date.now();
      const result = await docker([
        "run",
        "--name",
        names.operator,
        ...common,
        "--network",
        "none",
        ...mount(control, "/run/repository-control", false),
        ...mount(sessions, "/sessions", false),
        "--entrypoint",
        "node",
        clientId,
        "/app/dist/drivers/repo/github/access/client/operator.js",
        operation,
        "--socket",
        "/run/repository-control/control.sock",
        ...args,
      ]).catch(async (error: unknown) => {
        // Finding 2655: one CI run timed out here after 30 s; the step normally takes under 2 s. Name the step
        // and the container's Docker state, so the next failure shows whether the container
        // never started, kept running or exited while `docker run` stayed attached.
        throw new Error(
          `operator ${operation} ${error instanceof Error ? error.message : "command failed"} after ${Date.now() - called} ms; ${await containerState(names.operator, called)}`,
          { cause: error },
        );
      });
      clientOutputs.push(result.stdout, result.stderr);
      await docker(["rm", names.operator]);
      created.delete(names.operator);
      return JSON.parse(result.stdout) as SessionStatus;
    }
    async function open(repositoryRef: string) {
      const selection = { namespaceId, repositoryRef, profile: "git-write" };
      const expectedBinding = resolveGitHubRepositoryBinding(registry, selection).grant;
      // The fixture supplies the attempt identity and deadline that the Worker normally saves.
      const now = Date.now();
      const admissionId = `${now}-${randomUUID()}`;
      await writeFile(
        join(sessions, "request.json"),
        JSON.stringify({
          ...selection,
          expectedBinding,
          durationSeconds: sessionSeconds,
          deadlineWallMs: now + sessionSeconds * 1000,
          preparedOnly: true,
        }),
        { mode: 0o600 },
      );
      return operator("open", [
        "--admission-id",
        admissionId,
        "--request-json",
        "/sessions/request.json",
        "--output",
        `/sessions/${repositoryRef}`,
        "--ca",
        "/sessions/public-ca.pem",
      ]);
    }
    const opened = await open("selected");
    assert.equal(await readFile(join(session, "ca.pem"), "utf8"), cert);
    const sibling = await open("sibling");
    assert.notEqual(opened.sessionId, sibling.sessionId);
    assert.equal(opened.state, "OPEN");
    // Reap Git subprocesses after a refused fetch. A zombie has an unreadable
    // /proc entry and the isolation probe must inspect every live process.
    await start(names.agent, [
      "--init",
      "--network",
      network,
      ...mount(session, "/session"),
      ...mount(workspace, "/workspace", false),
      "--workdir",
      "/workspace",
      "--entrypoint",
      "node",
      clientId,
      "-e",
      "setInterval(() => {}, 1000)",
    ]);
    async function observeContainer(role: "provider" | "service" | "agent") {
      const metadata = await inspect(names[role]);
      assert.equal(metadata.Image, role === "service" ? serviceId : clientId);
      return {
        image: metadata.Image,
        mounts: metadata.Mounts.map(({ Type, Source, Destination, RW }) => ({
          Type,
          Source,
          Destination,
          RW,
        })),
        path: metadata.Path,
        args: metadata.Args,
      };
    }
    const containers = {
      provider: await observeContainer("provider"),
      service: await observeContainer("service"),
      agent: await observeContainer("agent"),
    };
    assert.deepEqual(
      containers.agent.mounts
        .filter((item) => item.Type === "bind")
        .sort((left, right) => left.Destination.localeCompare(right.Destination)),
      [
        { Type: "bind", Source: session, Destination: "/session", RW: false },
        { Type: "bind", Source: workspace, Destination: "/workspace", RW: true },
      ],
    );
    assert.deepEqual(containers.service.args, [
      "/app/dist/repository-credentials.js",
      "--config",
      "/run/repository-credentials/config.json",
    ]);
    assert.equal(containers.service.path, "node");
    await docker([
      "exec",
      names.service,
      "node",
      "--input-type=module",
      "-e",
      "import { existsSync } from 'node:fs'; if (existsSync('/app/dist/drivers/repo/github/access/client')) process.exit(1);",
    ]);
    t.diagnostic(
      JSON.stringify({
        boundary: "separate ordinary containers; no network-confinement claim",
        containers,
      }),
    );

    const probeSource = await readFile(new URL("./probe.ts", import.meta.url), "utf8");
    async function scan({ duringClone = false } = {}) {
      const result = await docker(
        ["exec", "--interactive", names.agent, "node", "--input-type=module-typescript"],
        { input: probeSource },
      );
      const snapshot = JSON.parse(result.stdout) as AgentSnapshot;
      assert.deepEqual(snapshot.present, []);
      assert.ok(
        !Object.keys(snapshot.environment).some((name) =>
          /^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/.test(name),
        ),
        "no ambient provider token environment",
      );
      const secrets = [
        (await readFile(join(inputs, "tls.key"), "utf8")).split("\n")[1]!,
        token,
        token.slice(4),
        Buffer.from(token).toString("base64"),
        Buffer.from(`x-access-token:${token}`).toString("base64"),
      ];
      // The probe does see client files: the selected session's own bearer is there.
      const bearer = (await readFile(join(session, "bearer"), "utf8")).trim();
      assert.ok(result.stdout.includes(bearer), "probe observes the selected session files");
      secrets.push(await readFile(join(sessions, "sibling", "bearer"), "utf8"));
      const logs = await docker(["logs", names.agent]);
      const serviceLogs = await docker(["logs", names.service]);
      // Full inspect output covers each container's environment, labels and arguments.
      const inspected = await docker(["inspect", names.agent, names.service]);
      assertNoSecrets(
        result.stdout +
          clientOutputs.join("\n") +
          logs.stdout +
          logs.stderr +
          serviceLogs.stdout +
          serviceLogs.stderr +
          inspected.stdout +
          JSON.stringify(containers),
        secrets,
      );
      if (duringClone) {
        // The hold caught the clone itself, not some earlier credential use.
        assert.ok(
          snapshot.surfaces.some((surface) => surface.includes("/session\0git\0clone\0")),
          "held probe observes the running clone launcher",
        );
      }
      return snapshot.bytes;
    }
    await scan();
    async function client(command: string, args: string[], allowFailure = false) {
      const result = await docker(
        [
          "exec",
          names.agent,
          "node",
          "/app/dist/drivers/repo/github/access/client/launch.js",
          "/session",
          command,
          ...args,
        ],
        { allowFailure },
      );
      clientOutputs.push(result.stdout, result.stderr);
      return result;
    }
    // Hold the first authenticated Git request while scanning the running clone.
    const cloning = client("git", [
      "clone",
      `${gateway}/${repository}.git`,
      "/workspace/repository",
    ]);
    cloning.catch(() => {});
    try {
      await waitForPath(join(state, "held"));
      await scan({ duringClone: true });
    } finally {
      await writeFile(join(state, "release-hold"), "release", { mode: 0o600 });
      await cloning;
    }
    const head = await pushFeatureBranch(client);
    // Git configuration as the Agent sees it, with and without the session launcher.
    await client("git", ["-C", "/workspace/repository", "config", "--list", "--show-origin"]);
    const plainConfig = await docker([
      "exec",
      names.agent,
      "git",
      "-C",
      "/workspace/repository",
      "config",
      "--list",
      "--show-origin",
    ]);
    clientOutputs.push(plainConfig.stdout, plainConfig.stderr);
    const beforeClose = await eventually(async () => {
      const value = await report();
      return value?.pushedRef === head ? value : undefined;
    });
    assert.deepEqual(beforeClose.errors, []);
    assert.ok(beforeClose.gitTrace.some((entry) => entry.gitProtocol === "version=2"));
    assert.ok(beforeClose.gitTrace.some((entry) => entry.path.endsWith("/git-receive-pack")));
    assert.ok(permits > 0, "the broker obtained prepared credentials from the Worker");
    const permitsBeforeClose = permits;
    const scannedBytes = await scan();
    const closed = await operator("close", ["--session", opened.sessionId]);
    assert.ok(["CLOSED", "DISPOSED"].includes(closed.state));
    const denied = await client("git", ["-C", "/workspace/repository", "fetch", "origin"], true);
    assert.notEqual(denied.code, 0, "closed session must reject new client use");
    assert.equal(permits, permitsBeforeClose, "a closed session cannot request a new permit");
    const disposed = await eventually(async () => {
      const value = await operator("status", ["--session", opened.sessionId]);
      return value.state === "DISPOSED" ? value : undefined;
    });
    assert.equal(disposed.cleanup.pending, 0);
    assert.equal(disposed.cleanup.uncertain, 0);
    assert.equal(disposed.cleanup.auxiliaryPending, false);
    await docker(["kill", "--signal", "SIGTERM", names.service]);
    const exit = await docker(["wait", names.service], { timeout: 10000 });
    serviceStopped = true;
    assert.equal(exit.stdout.trim(), "0");
    assert.equal(
      (await inspect(names.provider)).State.Running,
      true,
      "provider must remain alive until service shutdown completes",
    );
    const logs = await docker(["logs", names.service]);
    const summary = logs.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ServiceOutput)
      .find((event) => event.event === "shutdown");
    assert.ok(summary, "production main must report its shutdown outcome");
    assert.equal(summary.graceExpired, false);
    assert.equal(summary.pendingActions, 0);
    assert.equal(summary.pendingCredentials, 0);
    assert.equal(summary.pendingAuxiliary, 0);
    assert.equal(summary.disposedSessions, 2);
    await scan();
    t.diagnostic(
      JSON.stringify({
        scannedBytes,
        gitHead: head,
        shutdown: summary,
      }),
    );
  })();
  return body;
}
