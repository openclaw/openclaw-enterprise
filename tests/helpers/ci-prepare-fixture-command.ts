import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { laneDefinition } from "../../scripts/ci/prepare-inputs.ts";
import { defaultK3sImage, lanesWithoutK3sAddons } from "../../scripts/ci/prepare.ts";
import { startFakePostgres } from "./fake-postgres-server.ts";
import {
  commandShim as fixtureCommandShim,
  startCommandServer,
  type CommandRequest,
} from "./fixture-command-server.ts";

// The external commands preparation runs (docker, podman, k3d, kubectl, helm, yq,
// corepack), faked for ci-prepare*.test.mjs through fixture-command-server.ts: each is
// a bash script answered by the test's command server. scripts/ci/prepare.ts and
// cleanup.ts still start every command as a real process and own its timeouts, signals
// and pipes; only the scenario logic below runs in the test process. A command sends
// the environment variables below. The fixture directory the scenarios write to is the
// server's, never the client's. `compose up` starts a fake PostgreSQL server
// (fake-postgres-server.ts) for the port the fixture reports, where its administrative
// SQL arrives (scripts/ci/postgres-admin.ts); each query is logged as a "postgres"
// command whose args are the database and the query. `compose down` stops it. The fake
// listens on that port's Unix socket in OPENCLAW_CI_POSTGRES_SOCKET_DIR. These command
// fixtures exercise orchestration and SQL sequencing, not Docker port allocation.
export const forwardedEnv = [
  "CI_FIXTURE_SCENARIO",
  "CI_FIXTURE_KUBERNETES_SERVER_VERSION",
  "OCC_POSTGRES_PORT",
  "OPENCLAW_CI_POSTGRES_SOCKET_DIR",
  "CI_FIXTURE_LANE",
  "CI_FIXTURE_ATTACHED_POSTGRES_PORT",
  "OCC_TEST_KUBERNETES_GATEWAY_IMAGE",
  "OCC_MIGRATION_DATABASE_URL",
  "OPENCLAW_CI_K3S_IMAGE",
];

const clusterNodes = ["server-0", "agent-0"] as const;
type ClusterNode = (typeof clusterNodes)[number];
type NodeState<T> = Partial<Record<ClusterNode, T>>;

type CommandState = {
  cluster?: string;
  clusterDeleted?: boolean;
  containersAvailable?: boolean;
  pulled?: boolean;
  nodeImagePulled?: boolean;
  tag?: string;
  controller?: string;
  runtime?: string;
  runtimeConfig?: string;
  importedNodes?: NodeState<boolean>;
  routeLookups?: number;
  aliases?: NodeState<string>;
  pinned?: NodeState<boolean>;
  criLookups?: NodeState<number>;
  agents?: number;
  createHung?: boolean;
  nodeListings?: number;
  podCidrReads?: number;
  fixtureImagePinned?: boolean;
  storageRestarted?: boolean;
} & Partial<Record<`imports:${ClusterNode}` | `containerdProbes:${ClusterNode}`, number>>;

type RecordedResources = { resources: { kind: string; name?: string }[] };
type PinManifest = {
  kind: string;
  metadata: { name: string; namespace: string };
  spec: {
    template: {
      spec: {
        automountServiceAccountToken: boolean;
        tolerations: { operator: string }[];
        containers: {
          image: string;
          imagePullPolicy: string;
          securityContext: {
            capabilities: { drop: string[] };
            readOnlyRootFilesystem: boolean;
          };
        }[];
      };
    };
  };
};

type StateStore = { json: string };
type PostgresRegistry = Map<
  string,
  Awaited<ReturnType<typeof startFakePostgres>> & { publishedPort: number }
>;
type FixtureServerOptions = { root: string; hungCommandExitMs: number };
type FakeCommandOptions = CommandRequest &
  FixtureServerOptions & { store: StateStore; postgresServers: PostgresRegistry };

const manifestMediaTypes: Readonly<Record<string, string | undefined>> = {
  "oci-index": "application/vnd.oci.image.index.v1+json",
  "docker-manifest-list": "application/vnd.docker.distribution.manifest.list.v2+json",
  "docker-manifest": "application/vnd.docker.distribution.manifest.v2+json",
};

// The state every command of one fixture shares, as the command processes shared one
// JSON file. A command works on a copy taken when it starts, and merges its changed
// keys back when it commits (an exit without a commit drops them), so concurrent
// commands see the same state they did as processes.
function createStateStore(): StateStore {
  return { json: "{}" };
}

async function fakeCommand({
  command,
  args,
  env,
  cwd,
  root,
  store,
  postgresServers,
  hungCommandExitMs,
  io,
}: FakeCommandOptions) {
  const { stdout, stderr, exit, exitAfter, closeStdout, lateStderr, readInput, holdPipes } = io;
  const scenario = env.CI_FIXTURE_SCENARIO;
  const lane = env.CI_FIXTURE_LANE;
  const nodeImage =
    laneDefinition(lane ?? "").env.OPENCLAW_CI_K3S_IMAGE ||
    env.OPENCLAW_CI_K3S_IMAGE ||
    defaultK3sImage;
  const initialState = store.json;
  const state = JSON.parse(initialState) as CommandState;
  const equals = (actual: unknown, expected: unknown) =>
    JSON.stringify(actual) === JSON.stringify(expected);
  const argument = (index: number) => {
    const value = args[index];
    assert.ok(value !== undefined, `missing ${command} argument at index ${index}`);
    return value;
  };
  const postgresContainerId = (project: string) =>
    createHash("sha256").update(project).digest("hex");
  const configId = "sha256:" + "b".repeat(64);
  const manifest =
    state.runtimeConfig && JSON.stringify({ config: { digest: state.runtimeConfig } });
  const runtimeDigest = manifest && "sha256:" + createHash("sha256").update(manifest).digest("hex");
  const importedRuntime = state.runtime && state.tag === state.runtime;
  const manifestDigest = (importedRuntime && runtimeDigest) || "sha256:" + "c".repeat(64);
  // The node of this fixture's cluster that a container name refers to, as one of the
  // fixed keys "server-0" and "agent-0" (undefined for any other name). Per-node state
  // is keyed by it, never by the command's own argument.
  const clusterNode = (name: string | undefined) =>
    clusterNodes.find((node) => name === "k3d-" + state.cluster + "-" + node);
  appendFileSync(
    join(root, "commands.jsonl"),
    JSON.stringify({
      command,
      args,
      envPublished: existsSync(join(root, "github.env")),
      at: Date.now(),
    }) + "\n",
  );
  // Preparation runs independent commands concurrently. Merge this command's
  // changes into the latest shared state so none is lost.
  function commitState() {
    const serializedState = JSON.stringify(state);
    // Parallel diagnostic reads must not overwrite the shared fixture state.
    if (serializedState === initialState) {
      return;
    }
    const before = JSON.parse(initialState) as CommandState;
    const latest = JSON.parse(store.json) as CommandState;
    for (const key of Object.keys(state) as (keyof CommandState)[]) {
      const value = state[key];
      if (JSON.stringify(value) === JSON.stringify(before[key])) {
        continue;
      }
      const previous = latest[key];
      const nested = (entry: unknown): entry is Record<string, unknown> =>
        entry !== null && typeof entry === "object" && !Array.isArray(entry);
      Object.assign(latest, {
        [key]: nested(value) && nested(previous) ? { ...previous, ...value } : value,
      });
    }
    store.json = JSON.stringify(latest);
  }
  function finish(output = "") {
    commitState();
    stdout(output);
    return exit(0);
  }
  // An external command that does not answer; preparation must time it out. It exits
  // on its own after the CLI watchdog, so a regression or a killed preparation cannot
  // leave it running.
  function hang() {
    return exitAfter(124, hungCommandExitMs);
  }
  // A descendant that keeps the command's output pipes open until the same bound. The
  // escaped one leaves the process group, and the command then ignores SIGTERM.
  function spawnPipeHolder(escaped: boolean) {
    holdPipes({
      ms: hungCommandExitMs,
      escaped,
      pidFile: join(root, "hung-pids"),
      escapedPidFile: join(root, "escaped-pids"),
    });
  }

  if (command === "docker" || command === "podman") {
    if (equals(args, ["version", "--format", "{{.Server.Version}}"])) {
      return finish("29.4.0\n");
    }
    for (const [list, format] of [
      [["ps", "-a"], "{{.Names}}"],
      [["network", "ls"], "{{.Name}}"],
      [["volume", "ls"], "{{.Name}}"],
    ] as const) {
      if (equals(args.slice(0, list.length), list)) {
        assert.ok(
          !state.cluster || state.clusterDeleted,
          "cluster inventory is checked after deletion",
        );
        // A cancelled preparation can own a planned cluster that was never created.
        // Keep exact ownership checks even when the fake has no live cluster name.
        const cluster =
          state.cluster ??
          (
            JSON.parse(readFileSync(join(root, "state.json"), "utf8")) as RecordedResources
          ).resources.find(({ kind }) => kind === "k3d-cluster")?.name;
        assert.ok(cluster, "cleanup must own a recorded cluster");
        const filter = argument(list.length + 1);
        assert.ok(["label=k3d.cluster=" + cluster, "name=k3d-" + cluster].includes(filter));
        assert.deepEqual(args.slice(list.length), ["--filter", filter, "--format", format]);
        return finish();
      }
    }
    assert.ok(typeof scenario === "string", "the Docker fixture requires CI_FIXTURE_SCENARIO");
    if (
      (scenario.startsWith("nodes-unready") || scenario === "cluster-create-failed") &&
      ["server-0", "agent-0"].some(
        (suffix) => args.at(-1) === "k3d-" + state.cluster + "-" + suffix,
      )
    ) {
      if (state.containersAvailable === false) {
        stderr("node container was removed by rollback\n");
        return exit(1);
      }
      if (equals(args.slice(0, 3), ["inspect", "--format", "{{json .State}}"])) {
        return finish(
          JSON.stringify({ Status: "running", Running: true, OOMKilled: false, ExitCode: 0 }),
        );
      }
      if (equals(args.slice(0, 3), ["logs", "--tail=20000", "--timestamps"])) {
        // The node's own error on stderr, followed by more kubectl retries against
        // localhost:8080 than the old 100-line tail held (finding 15).
        const retries = Array.from(
          { length: 150 },
          (_, second) =>
            new Date(Date.UTC(2026, 8, 23, 0, 1, second)).toISOString() +
            " The connection to the server localhost:8080 was refused - did you specify the right host or port?\n",
        ).join("");
        stderr(
          "2026-09-23T00:00:30Z E0923 00:00:30.000000 1 kubelet_node_status.go:1] " +
            '"Error updating node status" err="fixture node lease timeout"\n' +
            retries,
        );
        return finish(
          "2026-09-23T00:00:00Z network plugin is not ready\nTOKEN=do-not-publish-node-token\n",
        );
      }
    }
    // A hung create leaves the server running k3d's retry loop (finding 1174).
    if (
      scenario.startsWith("cluster-create-hangs") &&
      equals(args, ["top", "k3d-" + state.cluster + "-server-0"])
    ) {
      return finish(
        "UID PID PPID CMD\nroot 1 0 /bin/sh /bin/k3d-entrypoint.sh server\n" +
          "root 1600 1 kubectl uncordon k3d-" +
          state.cluster +
          "-server-0\n",
      );
    }
    // The pinned K3s node image, which preparation brings in before `k3d cluster create`.
    // The engine holds it, except in the node-image-absent scenarios until a pull succeeds.
    // A pull of an image the engine holds, or in node-image-pull-fails, fails.
    const nodeImageAbsent =
      ["node-image-absent", "node-image-pull-fails"].includes(scenario) && !state.nodeImagePulled;
    if (equals(args, ["image", "inspect", "--format", "{{json .RepoDigests}}", nodeImage])) {
      if (nodeImageAbsent) {
        stderr(`Error response from daemon: No such image: ${nodeImage}\n`);
        return exit(1);
      }
      return finish(JSON.stringify([nodeImage.replace(/:[^/@]+@/, "@")]) + "\n");
    }
    if (equals(args, ["pull", nodeImage])) {
      if (!nodeImageAbsent || scenario === "node-image-pull-fails") {
        stderr("Error response from daemon: manifest unknown: manifest unknown\n");
        return exit(1);
      }
      state.nodeImagePulled = true;
      return finish();
    }
    const sourceImage = env.OCC_TEST_KUBERNETES_GATEWAY_IMAGE;
    if (
      sourceImage &&
      equals(args, ["image", "inspect", "--format", "{{json .RepoDigests}}", sourceImage])
    ) {
      if (scenario === "hung-host-digests") {
        return hang();
      }
      if (scenario === "image-absent-late-stderr" && !state.pulled) {
        // Keep the real stderr pipe open after the command exits, so its missing
        // image diagnostic arrives during stream drain rather than process exit.
        lateStderr("Error response from daemon: No such image\n", 75);
        return exit(1);
      }
      if (
        scenario === "inspect-failed" ||
        (["image-absent", "podman-image-absent"].includes(scenario) && !state.pulled)
      ) {
        stderr(
          scenario === "inspect-failed"
            ? "Cannot connect to the Docker daemon\n"
            : scenario === "podman-image-absent"
              ? "failed to find image: image not known\n"
              : "Error response from daemon: No such image\n",
        );
        return exit(1);
      }
      const matching =
        ["local-digest", "hung-host-id", "hung-host-tag", "hung-host-platform"].includes(
          scenario,
        ) ||
        (state.pulled && scenario !== "pull-mismatch");
      return finish(
        JSON.stringify([
          matching ? sourceImage : "registry.example/other@sha256:" + "d".repeat(64),
        ]),
      );
    }
    if (sourceImage && equals(args, ["pull", sourceImage])) {
      state.pulled = true;
      return finish();
    }
    if (sourceImage && equals(args, ["image", "inspect", "--format", "{{.Id}}", sourceImage])) {
      if (scenario === "hung-host-id") {
        return hang();
      }
      return finish(configId + "\n");
    }
    if (sourceImage && args[0] === "tag" && args[1] === sourceImage) {
      if (scenario === "hung-host-tag") {
        return hang();
      }
      state.tag = argument(2);
      return finish();
    }
    if (command === "podman" && equals(args.slice(0, 2), ["ps", "--no-trunc"])) {
      const project = [...postgresServers.keys()].find((name) =>
        equals(args, [
          "ps",
          "--no-trunc",
          "--filter",
          `label=com.docker.compose.project=${name}`,
          "--filter",
          "label=com.docker.compose.service=postgres",
          "--format",
          "{{.ID}}",
        ]),
      );
      assert.ok(
        project,
        "Podman PostgreSQL lookup must match an active Compose project and service",
      );
      return finish(postgresContainerId(project) + "\n");
    }
    if (args[0] === "compose" && args[1] === "-f" && args[3] === "-p") {
      const project = argument(4);
      assert.match(project, /^openclaw_ci_pg_/);
      if (equals(args.slice(5), ["up", "-d", "--wait"])) {
        // Podman Compose needs an explicitly empty host port; Docker Compose uses 0.
        assert.equal(env.OCC_POSTGRES_PORT, command === "podman" ? "" : "0");
        const port = 45000 + postgresServers.size;
        // Only the final mapping has a socket. Looking up the old port must fail at SQL setup.
        const attachedPort = Number(env.CI_FIXTURE_ATTACHED_POSTGRES_PORT ?? port);
        assert.ok(env.OPENCLAW_CI_POSTGRES_SOCKET_DIR, "the fixture sets the socket directory");
        const server = await startFakePostgres({
          port: attachedPort,
          socketPath: join(env.OPENCLAW_CI_POSTGRES_SOCKET_DIR, `.s.PGSQL.${attachedPort}`),
          onQuery: (query, { database }) => {
            appendFileSync(
              join(root, "commands.jsonl"),
              JSON.stringify({ command: "postgres", args: [database, query], at: Date.now() }) +
                "\n",
            );
          },
        });
        postgresServers.set(project, { ...server, publishedPort: port });
        return finish();
      }
      if (command === "docker" && equals(args.slice(5), ["ps", "-q", "postgres"])) {
        assert.ok(postgresServers.has(project));
        return finish(postgresContainerId(project) + "\n");
      }
      if (equals(args.slice(5), ["down", "--volumes", "--remove-orphans"])) {
        await postgresServers.get(project)?.close();
        postgresServers.delete(project);
        return finish();
      }
    }
    if (
      equals(args, [
        "inspect",
        "--format",
        "{{json .NetworkSettings.Networks}}",
        `k3d-${state.cluster}-server-0`,
      ])
    ) {
      return finish(JSON.stringify({ [`k3d-${state.cluster}`]: {} }));
    }
    function postgresContainer(id: string) {
      const [, server] =
        [...postgresServers].find(([project]) => postgresContainerId(project) === id) ?? [];
      assert.ok(server);
      return server;
    }
    if (equals(args.slice(0, 3), ["network", "connect", `k3d-${state.cluster}`])) {
      const server = postgresContainer(argument(3));
      server.publishedPort = server.port;
      return finish();
    }
    if (equals(args.slice(0, 3), ["inspect", "--format", "{{json .NetworkSettings.Ports}}"])) {
      const port = postgresContainer(argument(3)).publishedPort;
      return finish(
        JSON.stringify({ "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(port) }] }),
      );
    }
    if (
      (scenario === "cache-progress" ||
        (scenario === "save-failed" && env.CI_FIXTURE_LANE === "k3d-otel")) &&
      equals(args.slice(0, 2), ["buildx", "build"])
    ) {
      // Repeated RUN headers model BuildKit switching between active vertices.
      // Probe and load deliberately differ: a load can reuse work from the probe.
      // Include private-looking text to prove the summary never forwards raw output.
      const probe = args.includes("--metadata-file");
      stderr(
        (probe
          ? "#1 importing cache manifest from https://cache.example.test/private-step\n"
          : "") +
          "#2 [openclaw-build 1/2] RUN synthetic-cache-credential\n" +
          "#2 [openclaw-build 1/2] RUN synthetic-cache-credential\n" +
          "#2 CACHED\n#2 CACHED\n" +
          "#3 [openclaw-build 2/2] RUN synthetic-build-command\n" +
          "#3 [openclaw-build 2/2] RUN synthetic-build-command\n" +
          (probe ? "#3 DONE 1.0s\n" : "#3 CACHED\n") +
          "#4 [openclaw-bridge-tests 1/1] RUN synthetic-sibling-command\n#4 CACHED\n" +
          "synthetic-build-output\n",
      );
    }
    if (scenario === "artifact-import" && equals(args.slice(0, 3), ["image", "load", "--input"])) {
      const [tag, config] = readFileSync(argument(3), "utf8").split("\n");
      assert.ok(tag && config);
      state.runtimeConfig = config;
      assert.match(tag, /^localhost\/openclaw-ci-image-.*\/runtime:local$/);
      state.runtime = tag;
      return finish();
    }
    // Artifact validation can fail before a runtime tag is created. Model the
    // Docker absence boundary; the real importer checks source/run/digest identity.
    if (
      scenario === "artifact-import" &&
      ![state.runtime, state.controller].includes(args.at(-1)) &&
      ((equals(args.slice(0, 2), ["image", "inspect"]) && args[2]?.startsWith("localhost/")) ||
        (equals(args.slice(0, 3), ["image", "rm", "-f"]) && args[3]?.startsWith("localhost/")))
    ) {
      stderr("Error response from daemon: No such image: " + args.at(-1) + "\n");
      return exit(1);
    }
    // The cache-only probe reports each image's config digest. In the engine-*
    // scenarios the cache resolves to images the engine may hold: engine-holds-images
    // holds both; the others fail one step of the probe.
    const heldImages = {
      controller: "sha256:" + "d".repeat(64),
      runtime: "sha256:" + "e".repeat(64),
    };
    const absentImage = "sha256:" + "f".repeat(64);
    if (
      equals(args.slice(0, 4), ["buildx", "build", "--output", "type=image,push=false,store=false"])
    ) {
      assert.equal(args[4], "--provenance=false");
      assert.equal(args.includes("--load") || args.includes("--cache-to"), false);
      // A cache miss builds every step in the probe; this one outlasts the lane's time.
      if (scenario === "image-probe-hung") {
        stderr("#12 [openclaw-build 5/9] RUN pnpm build\n");
        return hang();
      }
      const role = args.includes("--target") ? "controller" : "runtime";
      const metadata = resolve(cwd, argument(args.indexOf("--metadata-file") + 1));
      if (scenario === "engine-bad-metadata") {
        // The runtime field is an array whose string representation looks like a valid digest.
        writeFileSync(
          metadata,
          role === "controller"
            ? "{"
            : JSON.stringify({
                "containerimage.config.digest": [heldImages.runtime],
              }),
        );
        return finish();
      }
      writeFileSync(
        metadata,
        JSON.stringify({
          "containerimage.config.digest": scenario.startsWith("engine-")
            ? heldImages[role]
            : absentImage,
        }),
      );
      return finish();
    }
    if (
      equals(args.slice(0, 4), ["image", "inspect", "--format", "{{.Id}}"]) &&
      [...Object.values(heldImages), absentImage].some((image) => image === args[4])
    ) {
      if (scenario === "engine-inspect-hung") {
        return hang();
      }
      if (scenario === "engine-inspect-failed") {
        stderr("Cannot connect to the Docker daemon\n");
        return exit(1);
      }
      // The engine holds another image under the reference (a different ID).
      if (scenario === "engine-holds-different") {
        return finish("sha256:" + "a".repeat(64) + "\n");
      }
      if (scenario.startsWith("engine-")) {
        return finish(args[4] + "\n");
      }
      stderr("Error response from daemon: No such image: " + args[4] + "\n");
      return exit(1);
    }
    if (
      scenario === "engine-tag-failed" &&
      args[0] === "tag" &&
      args.length === 3 &&
      Object.values(heldImages).some((image) => image === args[1])
    ) {
      stderr("Error response from daemon: synthetic tag failure\n");
      return exit(1);
    }
    if (scenario === "engine-holds-images" && args[0] === "tag" && args.length === 3) {
      const role = (["controller", "runtime"] as const).find((key) => heldImages[key] === args[1]);
      assert.ok(role, argument(1));
      const tag = argument(2);
      assert.match(tag, new RegExp("/" + role + ":local$"));
      state[role] = tag;
      return finish();
    }
    // The warm job builds the runtime image's OpenClaw build stage alone first.
    if (
      equals(args.slice(0, 6), [
        "buildx",
        "build",
        "--output",
        "type=cacheonly",
        "--target",
        "openclaw-build",
      ])
    ) {
      assert.equal(
        args.includes("--load") || args.includes("-t") || args.includes("--cache-to"),
        false,
      );
      assert.ok(argument(args.indexOf("-f") + 1).endsWith("/deploy/runtime/Dockerfile"));
      assert.equal(state.runtime, undefined, "the stage builds before the runtime image");
      return finish();
    }
    // The warm job's cache export, after that image's build and load.
    if (equals(args.slice(0, 4), ["buildx", "build", "--output", "type=cacheonly"])) {
      assert.equal(args.includes("--load") || args.includes("-t"), false);
      const role = args.includes("--target") ? "controller" : "runtime";
      assert.ok(state[role], role + " exports after its build");
      if (role === "controller" && scenario === "controller-cache-export-hung") {
        return hang();
      }
      if (scenario === `${role}-cache-export-failed`) {
        stderr("#52 exporting to GitHub Actions Cache\nERROR: synthetic export failure\n");
        return exit(1);
      }
      return finish();
    }
    if (
      (equals(args.slice(0, 2), ["buildx", "build"]) ||
        (scenario === "artifact-import" && args[0] === "build")) &&
      args.includes("--target")
    ) {
      assert.equal(args[args.indexOf("--target") + 1], "runtime");
      if (scenario === "controller-build-failed") {
        // The tag is owned before the build; cleanup must still remove it.
        state.controller = argument(args.indexOf("-t") + 1);
        commitState();
        stderr("#7 [runtime 3/9] synthetic controller step\nERROR: synthetic build failure\n");
        return exit(1);
      }
      assert.equal(args.at(-1), ".");
      state.controller = argument(args.indexOf("-t") + 1);
      return finish();
    }
    if (
      (args[0] === "build" || equals(args.slice(0, 2), ["buildx", "build"])) &&
      args.includes("-f")
    ) {
      assert.ok(argument(args.indexOf("-f") + 1).endsWith("/deploy/runtime/Dockerfile"));
      if (scenario === "image-build-hung") {
        stderr("#14 exporting to image\n");
        return hang();
      }
      state.runtime = argument(args.indexOf("-t") + 1);
      return finish();
    }
    if (args[0] === "build" && args.includes("OPENCLAW_DOCKER_BUILD_SKIP_DTS=1")) {
      state.runtime = argument(args.indexOf("-t") + 1);
      stderr("#1 [native-build 1/1] RUN synthetic-native-command\n#1 CACHED\n");
      return finish();
    }
    // The main image cache warm job keeps its runtime image under a tag naming its ID.
    if (state.runtime && equals(args, ["image", "inspect", "--format", "{{.Id}}", state.runtime])) {
      return finish(configId + "\n");
    }
    if (args[0] === "tag" && args[2]?.startsWith("localhost/openclaw-ci-main/")) {
      assert.deepEqual(args, [
        "tag",
        state.runtime,
        "localhost/openclaw-ci-main/runtime:bbbbbbbbbbbb",
      ]);
      if (scenario === "warm-runtime-tag-failed") {
        stderr("Error response from daemon: synthetic runtime retention failure\n");
        return exit(1);
      }
      return finish();
    }
    if (equals(args.slice(0, 3), ["build", "--pull=false", "-t"]) && args.length === 5) {
      // The fixture build overlaps cluster creation, so its tag cannot name the cluster.
      const tag = argument(3);
      assert.match(tag, /^localhost\/openclaw-ci-image-[a-z0-9-]+\/fixture:local$/);
      state.tag = tag;
      return finish();
    }
    if (
      (state.runtime && equals(args, ["image", "inspect", state.runtime])) ||
      (scenario === "artifact-import" &&
        state.controller &&
        equals(args, ["image", "inspect", state.controller]))
    ) {
      // Owned local images enter the same export path as the fixture image.
      state.tag = argument(2);
      return finish("[]\n");
    }
    if (equals(args, ["image", "inspect", state.tag])) {
      if (scenario === "hung-host-owned") {
        return hang();
      }
      return finish("[]\n");
    }
    // Images and Packaging pulls its pinned Node base image after the builds.
    if (
      equals(args.slice(0, 4), ["image", "inspect", "--format", "{{json .RepoDigests}}"]) &&
      args[4]?.startsWith("docker.io/library/node:")
    ) {
      return finish(JSON.stringify([args[4].replace(/:[^/@]+@/, "@")]) + "\n");
    }
    if (
      equals(args.slice(0, 4), ["image", "inspect", "--format", "{{.Id}}"]) &&
      args[4]?.startsWith("docker.io/library/node:")
    ) {
      return finish(configId + "\n");
    }
    if (equals(args, ["image", "inspect", "--format", "{{.Id}}", state.tag])) {
      return finish((command === "podman" ? configId.slice("sha256:".length) : configId) + "\n");
    }
    if (equals(args, ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", state.tag])) {
      if (scenario === "hung-host-platform") {
        return hang();
      }
      return finish("linux/amd64\n");
    }
    const expectedSave =
      command === "podman"
        ? ["image", "save", state.tag]
        : ["image", "save", "--platform", "linux/amd64", state.tag];
    if (equals(args, expectedSave)) {
      if (scenario === "save-failed-late-exit") {
        // The truncated stream ends before the export's exit is seen. A busy runner can
        // observe an ordinary exit that late; closing the output a second early
        // reproduces that order.
        stdout("synthetic image");
        stderr("synthetic export failure\n");
        closeStdout();
        return exitAfter(23, 1_000);
      }
      if (scenario === "save-failed") {
        // A truncated export must fail preparation even if a node accepts it.
        stdout("synthetic image");
        stderr("synthetic export failure\n");
        return exit(23);
      }
      return finish("synthetic image archive " + state.tag + "\n");
    }
    if (equals(args, ["image", "rm", "-f", state.tag])) {
      return finish();
    }
    // The hung tag never created its local tag, nor did a build stopped for the lane's time,
    // so the engine has nothing to remove.
    if (
      ["hung-host-tag", "image-probe-hung", "image-build-hung", "image-out-of-time"].includes(
        scenario,
      ) &&
      equals(args.slice(0, 3), ["image", "rm", "-f"]) &&
      args[3]?.startsWith("localhost/")
    ) {
      stderr("Error response from daemon: No such image: " + args[3] + "\n");
      return exit(1);
    }
    if (state.runtime && equals(args, ["image", "rm", "-f", state.runtime])) {
      return finish();
    }
    if (state.controller && equals(args, ["image", "rm", "-f", state.controller])) {
      return finish();
    }
    const importNode = equals(args.slice(0, 2), ["exec", "-i"]) ? clusterNode(args[2]) : undefined;
    if (importNode) {
      assert.deepEqual(args.slice(3), [
        "ctr",
        "-n",
        "k8s.io",
        "images",
        "import",
        "--all-platforms",
        "--label",
        "io.cri-containerd.pinned=pinned",
        "-",
      ]);
      // The worker's containerd stops answering during its first import (finding 1006). The
      // other cases pin which failures get the one retry.
      const importKey = `imports:${importNode}` as const;
      const imports = (state[importKey] ?? 0) + 1;
      state[importKey] = imports;
      const socket = "/run/k3s/containerd/containerd.sock: connect: ";
      let refusal: string | undefined;
      if (importNode === "agent-0") {
        if (scenario === "containerd-refuses-imports") {
          refusal = socket + "connection refused";
        }
        if (imports === 1) {
          if (scenario === "containerd-restart") {
            refusal = socket + "connection refused";
          }
          if (scenario === "containerd-socket-missing") {
            refusal = socket + "no such file or directory";
          }
          if (scenario === "other-socket-refused") {
            refusal = "/run/other.sock: connect: connection refused";
          }
        }
      }
      if (refusal) {
        commitState();
        stderr(
          'ctr: connection error: desc = "transport: Error while dialing: dial unix ' +
            refusal +
            '"\n',
        );
        return exit(1);
      }
      // The worker fails before reading, which stops the export early.
      if (scenario === "nonzero-worker-import" && importNode === "agent-0") {
        stderr("synthetic import command failure\n");
        return exit(17);
      }
      const archive = await readInput();
      if (scenario === "nonzero-import") {
        stderr("synthetic import command failure\n");
        return exit(17);
      }
      if (archive !== "synthetic image archive " + state.tag + "\n") {
        stderr("ctr: unexpected EOF\n");
        return exit(1);
      }
      if (scenario !== "missing-tag") {
        state.importedNodes ??= {};
        state.importedNodes[importNode] = true;
      }
      return finish();
    }
    const node = args[0] === "exec" ? clusterNode(args[1]) : undefined;
    if (node) {
      const alias = state.aliases?.[node];
      if (
        scenario?.startsWith("slack-helm-") &&
        equals(args.slice(2), ["ip", "route", "get", "10.42.3.34"])
      ) {
        assert.equal(node, "server-0");
        if (scenario === "slack-helm-default-route") {
          return finish("10.42.3.34 via 172.19.0.1 dev eth0 src 172.19.0.2\n");
        }
        if (scenario === "slack-helm-no-route") {
          stderr("RTNETLINK answers: Network unreachable\n");
          return exit(2);
        }
        if (scenario === "slack-helm-wrong-device") {
          return finish("10.42.3.34 dev flannel.1 src 10.42.3.33\n");
        }
        if (scenario === "slack-helm-wrong-source") {
          return finish("10.42.3.34 dev cni0 src 10.42.3.17\n");
        }
        if (scenario === "slack-helm-duplicate-source") {
          return finish("10.42.3.34 dev cni0 src 10.42.3.33 src 10.42.3.35\n");
        }
        return finish("10.42.3.34 dev cni0 src 10.42.3.33 uid 0\n    cache\n");
      }
      if (equals(args.slice(2), ["ip", "route", "get", "10.42.7.0"])) {
        assert.ok(node === "server-0");
        // Node readiness can precede Flannel's cross-node route. The first lookup
        // then selects the container network, which must never become the allowlist.
        state.routeLookups = (state.routeLookups ?? 0) + 1;
        if (scenario === "delayed-overlay-route" && state.routeLookups === 1) {
          return finish("10.42.7.0 via 172.19.0.1 dev eth0 src 172.19.0.2\n");
        }
        return finish(
          scenario === "missing-proxy-source"
            ? "10.42.7.0 dev flannel.1\n"
            : "10.42.7.0 via 10.42.7.0 dev flannel.1 src 10.42.3.0\n",
        );
      }
      if (equals(args.slice(2), ["ctr", "-n", "k8s.io", "version"])) {
        // A Ready worker whose containerd refuses connections for a while (finding 1006).
        const probeKey = `containerdProbes:${node}` as const;
        const probes = (state[probeKey] ?? 0) + 1;
        state[probeKey] = probes;
        if (scenario === "hung-containerd-probe" && node === "agent-0") {
          return hang();
        }
        // In the hung case the server refuses until the worker's hang ends the wait.
        if (
          (node === "agent-0" &&
            (scenario === "containerd-down" || (scenario === "late-worker" && probes <= 2))) ||
          scenario === "hung-containerd-probe"
        ) {
          commitState();
          stderr(
            'ctr: connection error: desc = "transport: Error while dialing: dial unix ' +
              '/run/k3s/containerd/containerd.sock: connect: connection refused"\n',
          );
          return exit(1);
        }
        return finish("Client:\n  Version:  v2.1.5-k3s1\n\nServer:\n  Version:  v2.1.5-k3s1\n");
      }
      if (
        importedRuntime &&
        manifest &&
        equals(args.slice(2), ["ctr", "-n", "k8s.io", "content", "get", manifestDigest])
      ) {
        return finish(manifest);
      }
      const ctr = ["ctr", "-n", "k8s.io", "images"];
      if (equals(args.slice(2), [...ctr, "list"])) {
        if (scenario === "hung-ctr-list" && node === "agent-0") {
          return hang();
        }
        // The first list on the server is the digest lookup after the import.
        if (scenario === "hung-server-list" && node === "server-0") {
          return hang();
        }
        const references = [state.importedNodes?.[node] && state.tag, alias].filter(Boolean);
        return finish(
          "REF TYPE DIGEST SIZE PLATFORMS LABELS\n" +
            references
              .map((ref) => {
                const mediaType =
                  manifestMediaTypes[scenario] ?? "application/vnd.oci.image.manifest.v1+json";
                const digest =
                  scenario === "wrong-worker-containerd-digest" &&
                  node === "agent-0" &&
                  ref === alias
                    ? "sha256:" + "d".repeat(64)
                    : manifestDigest;
                return `${ref} ${mediaType} ${digest} 1 linux/amd64 -\n`;
              })
              .join(""),
        );
      }
      if (equals(args.slice(2, 8), [...ctr, "tag", state.tag]) && args.length === 9) {
        if (scenario === "hung-ctr-tag" && node === "agent-0") {
          return hang();
        }
        if (scenario !== "missing-alias") {
          state.aliases ??= {};
          state.aliases[node] = argument(8);
        }
        return finish();
      }
      if (scenario === "missing-alias" && equals(args.slice(2, 7), [...ctr, "label"])) {
        stderr("ctr: canonical image not found\n");
        return exit(1);
      }
      if (
        equals(args.slice(2), [...ctr, "label", alias, "io.cri-containerd.pinned=pinned"]) &&
        alias
      ) {
        state.pinned ??= {};
        state.pinned[node] = true;
        return finish();
      }
      if (
        equals(args.slice(2, 7), [...ctr, "rm"]) &&
        args.length === 8 &&
        ([state.tag, alias].includes(args[7]) ||
          (scenario === "artifact-import" &&
            state.runtime &&
            [
              state.runtime,
              state.runtime.replace(/:local$/, `@${runtimeDigest || manifestDigest}`),
            ].includes(argument(7))))
      ) {
        return finish();
      }
      if (equals(args.slice(2), ["crictl", "inspecti", alias]) && alias) {
        if (scenario === "hung-worker-cri" && node === "agent-0") {
          // A cache-miss answer before the hang: a timeout must still not be retried as one.
          stderr('time="2026-10-06T11:05:15Z" level=fatal msg="no such image"\n');
          return hang();
        }
        if (
          scenario === "missing-cri" ||
          (scenario === "missing-worker-cri" && node === "agent-0")
        ) {
          stderr("synthetic CRI image not found\n");
          return exit(19);
        }
        // CRI fills its image cache from containerd events after ctr tags the
        // reference, so the worker's CRI can briefly miss it, or never catch up.
        state.criLookups ??= {};
        state.criLookups[node] = (state.criLookups[node] ?? 0) + 1;
        if (
          node === "agent-0" &&
          (scenario === "absent-worker-cri" ||
            (scenario === "lagging-worker-cri" && state.criLookups[node] <= 2))
        ) {
          commitState();
          stderr(
            'time="2026-10-06T11:05:15Z" level=fatal msg="no such image \\"' +
              alias +
              '\\" present"\n',
          );
          return exit(1);
        }
        const status: {
          id: string;
          repoDigests: (string | number)[] | string;
          pinned?: boolean | string;
        } = {
          id: (importedRuntime && state.runtimeConfig) || configId,
          repoDigests: [alias],
          pinned:
            state.pinned?.[node] === true &&
            !(
              node === "agent-0" &&
              (scenario === "unpinned-worker-cri" ||
                (scenario === "lagging-worker-pin" && state.criLookups[node] <= 2))
            ),
        };
        if (node === "agent-0") {
          switch (scenario) {
            case "wrong-worker-cri-digest":
              status.repoDigests = [alias.replace(manifestDigest, "sha256:" + "d".repeat(64))];
              break;
            case "string-worker-cri-digests":
              status.repoDigests = `${alias}0`;
              break;
            case "mixed-worker-cri-digests":
              status.repoDigests = [alias, 42];
              break;
            case "malformed-worker-cri-pin":
              status.pinned = "true";
              break;
            case "lagging-worker-missing-pin":
              if (state.criLookups[node] <= 2) {
                delete status.pinned;
              }
              break;
          }
        }
        return finish(JSON.stringify({ status }));
      }
    }
  }
  if (command === "helm" && equals(args, ["version", "--short"])) {
    return finish("v3.19.0\n");
  }
  if (command === "yq" && equals(args, ["--version"])) {
    return finish("yq (https://github.com/mikefarah/yq/) version v4.45.1\n");
  }
  if (command === "corepack" && equals(args, ["pnpm", "db:migrate"])) {
    const migrationUrl = env.OCC_MIGRATION_DATABASE_URL;
    assert.ok(typeof migrationUrl === "string", "the migration fixture requires its database URL");
    assert.match(migrationUrl, /^postgresql:\/\/occ_migrator:.*\/openclaw_k8s_/);
    return finish();
  }
  if (command === "k3d") {
    if (equals(args, ["version"])) {
      return finish("k3d version v5.8.3\n");
    }
    // Only lanes whose tests need no Gateway API or other K3s add-on skip them.
    const addonArgs =
      lane !== undefined && lanesWithoutK3sAddons.has(lane)
        ? ["--k3s-arg", "--disable=traefik,servicelb,metrics-server@server:*"]
        : [];
    if (equals(args.slice(0, 2), ["cluster", "create"])) {
      const cluster = argument(2);
      assert.match(cluster, /^openclaw-k8s-/);
      assert.deepEqual(args.slice(3, 5), ["--image", nodeImage]);
      // A channel such as +v1.35 makes k3d query update.k3s.io on every cluster
      // create; the forwarded node image must identify an immutable K3s build.
      assert.match(argument(4), /:v1\.\d+\.\d+-k3s\d+@sha256:[a-f0-9]{64}$/);
      // Two-node clusters (the fixture lanes' cross-node plugin status) share a storage volume.
      if (args[8] === "1") {
        assert.deepEqual(args.slice(5, 10), ["--servers", "1", "--agents", "1", "--volume"]);
        const [storageDirectory = "", mount] = argument(10).split(":");
        assert.equal(mount, "/var/lib/rancher/k3s/storage@all");
        assert.ok(
          existsSync(resolve(cwd, storageDirectory)),
          "both nodes must mount an existing shared host directory",
        );
        assert.equal(args[11], "--api-port");
        assert.match(argument(12), /^127\.0\.0\.1:\d+$/);
        const optionsEnd = 16 + addonArgs.length;
        assert.deepEqual(args.slice(13, optionsEnd), [
          "--kubeconfig-update-default=false",
          "--kubeconfig-switch-context=false",
          "--no-lb",
          ...addonArgs,
        ]);
        // The creation-failure case models k3d's default rollback so it can prove
        // that the preparation owner retains containers for diagnosis and cleanup.
        if (scenario !== "cluster-create-failed") {
          assert.deepEqual(args.slice(optionsEnd), ["--no-rollback"]);
        } else {
          assert.ok(
            equals(args.slice(optionsEnd), []) || equals(args.slice(optionsEnd), ["--no-rollback"]),
          );
        }
      } else {
        assert.deepEqual(args.slice(5, 10), ["--servers", "1", "--agents", "0", "--api-port"]);
        assert.match(argument(10), /^127\.0\.0\.1:\d+$/);
        const options = [
          "--kubeconfig-update-default=false",
          "--kubeconfig-switch-context=false",
          "--no-lb",
          ...addonArgs,
        ];
        assert.ok(
          equals(args.slice(11), options) ||
            (env.CI_FIXTURE_LANE === "staging-signin" &&
              equals(args.slice(11), [...options, "--no-rollback"])),
        );
      }
      state.cluster = cluster;
      state.agents = Number(args[args.indexOf("--agents") + 1]);
      state.clusterDeleted = false;
      const hangOnce =
        scenario === "cluster-create-hangs-once" || scenario === "cluster-create-hangs-escaped";
      if (scenario === "cluster-create-hangs" || (hangOnce && !state.createHung)) {
        state.createHung = true;
        commitState();
        stderr("\u001b[36mINFO\u001b[0m[0002] Starting node 'k3d-" + args[2] + "-server-0'\n");
        // The escaped case ignores SIGTERM and its descendant leaves the group, so
        // only SIGKILL stops k3d and nothing can close the held pipes.
        const escaped = scenario === "cluster-create-hangs-escaped";
        // A descendant that shares the output pipes, as a credential helper would.
        // The timeout must reach it, or "close" never comes. The command records its
        // own and the descendant's process IDs in hung-pids (escaped: escaped-pids).
        spawnPipeHolder(escaped);
        return hang();
      }
      if (scenario === "cluster-create-failed") {
        state.containersAvailable = args.includes("--no-rollback");
        commitState();
        stderr("synthetic cluster creation failure\n");
        return exit(1);
      }
      return finish();
    }
    if (equals(args, ["kubeconfig", "get", state.cluster])) {
      return finish("apiVersion: v1\n");
    }
    if (equals(args, ["cluster", "list", "-o", "json"])) {
      return finish(
        JSON.stringify(!state.cluster || state.clusterDeleted ? [] : [{ name: state.cluster }]),
      );
    }
    if (equals(args, ["cluster", "delete", state.cluster])) {
      state.clusterDeleted = true;
      return finish();
    }
  }
  if (command === "kubectl") {
    if (equals(args, ["version", "--client=true"])) {
      return finish("{}\n");
    }
    if (
      args[0] === "--kubeconfig" &&
      args[2] === "--context" &&
      args[3] === "k3d-" + state.cluster
    ) {
      if (!existsSync(resolve(cwd, argument(1)))) {
        stderr("kubeconfig is unavailable\n");
        return exit(1);
      }
      if (equals(args.slice(4), ["config", "view", "--minify", "--flatten", "-o", "json"])) {
        return finish(
          JSON.stringify({ clusters: [{ cluster: { server: "https://127.0.0.1:6443" } }] }),
        );
      }
      if (equals(args.slice(4), ["get", "nodes", "-o", "name"])) {
        // The worker can register after the server (finding 1006), and the API server can
        // refuse the first listing.
        state.nodeListings = (state.nodeListings ?? 0) + 1;
        const worker =
          (state.agents ?? 0) > 0 && !(scenario === "late-worker" && state.nodeListings <= 2);
        commitState();
        if (scenario === "late-worker" && state.nodeListings === 1) {
          stderr("The connection to the server 127.0.0.1:6443 was refused\n");
          return exit(1);
        }
        return finish(
          "node/k3d-" +
            state.cluster +
            "-server-0\n" +
            (worker ? "node/k3d-" + state.cluster + "-agent-0\n" : ""),
        );
      }
      if (
        equals(args.slice(4), ["wait", "--for=condition=Ready", "nodes", "--all", "--timeout=120s"])
      ) {
        assert.equal(
          (state.nodeListings ?? 0) > 0,
          true,
          "the Ready wait follows node registration",
        );
        assert.ok(typeof scenario === "string", "the kubectl fixture requires CI_FIXTURE_SCENARIO");
        if (scenario.startsWith("nodes-unready")) {
          stderr("synthetic node readiness timeout\n");
          return exit(1);
        }
        return finish();
      }
      if (equals(args.slice(4), ["version", "-o", "json"])) {
        return finish(
          JSON.stringify({
            serverVersion: {
              gitVersion:
                env.CI_FIXTURE_KUBERNETES_SERVER_VERSION ??
                (scenario === "wrong-server-version" ? "v1.34.11+k3s1" : "v1.35.8+k3s1"),
            },
          }),
        );
      }
      if (
        equals(args.slice(4), ["get", "node", "k3d-" + state.cluster + "-agent-0", "-o", "json"])
      ) {
        // The node IPAM controller can assign a Ready worker's Pod CIDR late (finding 1666).
        state.podCidrReads = (state.podCidrReads ?? 0) + 1;
        if (scenario === "hung-pod-cidr-read") {
          return hang();
        }
        const refusedFirst =
          scenario === "late-pod-cidr" || scenario === "refused-then-no-pod-cidr";
        if (refusedFirst && state.podCidrReads === 1) {
          // First refused, then Ready without a Pod CIDR, then (late-pod-cidr only) assigned.
          commitState();
          stderr("synthetic node read refusal\n");
          return exit(1);
        }
        if (
          scenario === "no-pod-cidr" ||
          scenario === "refused-then-no-pod-cidr" ||
          (scenario === "late-pod-cidr" && state.podCidrReads <= 2)
        ) {
          return finish(
            JSON.stringify({ spec: { providerID: "k3s://k3d-" + state.cluster + "-agent-0" } }),
          );
        }
        return finish(JSON.stringify({ spec: { podCIDR: "10.42.7.0/24" } }));
      }
      if (equals(args.slice(4), ["get", "nodes", "-o", "json"])) {
        assert.ok(typeof scenario === "string", "the kubectl fixture requires CI_FIXTURE_SCENARIO");
        if (scenario.startsWith("slack-helm-")) {
          const server = {
            metadata: { name: `k3d-${state.cluster}-server-0` },
            spec: {
              podCIDR: scenario === "slack-helm-invalid-cidr" ? "10.42.3.33/28" : "10.42.3.32/28",
            },
          };
          const items = scenario === "slack-helm-missing-node" ? [] : [server];
          if (scenario === "slack-helm-extra-node") {
            items.push({
              metadata: { name: `k3d-${state.cluster}-agent-0` },
              spec: { podCIDR: "10.42.7.0/24" },
            });
          }
          return finish(JSON.stringify({ items }));
        }
        if (scenario.startsWith("nodes-unready")) {
          return finish(
            JSON.stringify({
              items: [
                {
                  metadata: {
                    name: "k3d-" + state.cluster + "-agent-0",
                    annotations: { private: "do-not-publish-node-annotation" },
                  },
                  spec: { providerID: "do-not-publish-node-spec" },
                  status: {
                    conditions: [
                      {
                        type: "Ready",
                        status: "False",
                        reason: "KubeletNotReady",
                        message: "NetworkPluginNotReady",
                      },
                    ],
                  },
                },
              ],
            }),
          );
        }
        return finish(
          JSON.stringify({
            items: [
              {
                metadata: { name: "worker" },
                spec: {
                  taints: [{ key: "node.kubernetes.io/disk-pressure", effect: "NoSchedule" }],
                },
                status: {
                  conditions: [
                    { type: "DiskPressure", status: "True", reason: "KubeletHasDiskPressure" },
                  ],
                },
              },
            ],
          }),
        );
      }
      if (equals(args.slice(4, 6), ["--namespace", "kube-system"])) {
        if (equals(args.slice(6), ["get", "pods", "-o", "json"])) {
          if (scenario === "nodes-unready-diagnostics-failed") {
            stderr("synthetic diagnostic API failure\n");
            return exit(1);
          }
          return finish(
            JSON.stringify({
              items: [
                {
                  metadata: { name: "coredns-fixture" },
                  spec: {
                    containers: [{ env: [{ name: "PRIVATE", value: "do-not-publish-pod-spec" }] }],
                  },
                  status: {
                    phase: "Pending",
                    conditions: [
                      { type: "PodScheduled", status: "False", reason: "Unschedulable" },
                    ],
                  },
                },
              ],
            }),
          );
        }
        if (equals(args.slice(6), ["get", "events", "-o", "json"])) {
          // The diagnostic command timeout kills this read.
          if (scenario === "nodes-unready-diagnostics-failed") {
            return hang();
          }
          return finish(
            JSON.stringify({
              items: [
                {
                  type: "Warning",
                  reason: "FailedScheduling",
                  message: "fixture network is not ready",
                  involvedObject: { kind: "Pod", name: "coredns-fixture" },
                },
              ],
            }),
          );
        }
        if (equals(args.slice(6, 8), ["apply", "-f"]) && args.length === 9) {
          const manifest = JSON.parse(
            readFileSync(resolve(cwd, argument(8)), "utf8"),
          ) as PinManifest;
          assert.equal(manifest.kind, "DaemonSet");
          assert.equal(manifest.metadata.name, "openclaw-ci-fixture-image-pin");
          assert.equal(manifest.metadata.namespace, "kube-system");
          const pod = manifest.spec.template.spec;
          assert.equal(pod.automountServiceAccountToken, false);
          assert.deepEqual(pod.tolerations, [{ operator: "Exists" }]);
          assert.equal(pod.containers.length, 1);
          const [container] = pod.containers;
          assert.ok(container);
          assert.ok(state.aliases, "the fixture image is tagged before pinning");
          assert.equal(container.image, Object.values(state.aliases)[0]);
          assert.equal(container.imagePullPolicy, "Never");
          assert.deepEqual(container.securityContext.capabilities.drop, ["ALL"]);
          assert.equal(container.securityContext.readOnlyRootFilesystem, true);
          state.fixtureImagePinned = true;
          return finish();
        }
        if (
          equals(args.slice(6), [
            "rollout",
            "status",
            "daemonset/openclaw-ci-fixture-image-pin",
            "--timeout=120s",
          ])
        ) {
          assert.equal(state.fixtureImagePinned, true);
          return finish();
        }
        if (
          equals(args.slice(6), [
            "rollout",
            "status",
            "deployment/local-path-provisioner",
            "--timeout=120s",
          ])
        ) {
          if (
            scenario === "storage-unready" ||
            (scenario === "storage-after-image-unready" && state.storageRestarted)
          ) {
            stderr("deployment exceeded its progress deadline\n");
            return exit(1);
          }
          return finish();
        }
        if (equals(args.slice(6), ["rollout", "restart", "deployment/local-path-provisioner"])) {
          state.storageRestarted = true;
          return finish();
        }
        if (
          equals(args.slice(6), [
            "get",
            "pods",
            "--selector=app=local-path-provisioner",
            "-o",
            "json",
          ])
        ) {
          return finish(
            JSON.stringify({
              items: [
                {
                  metadata: { name: "local-path-provisioner-fixture" },
                  spec: {
                    nodeSelector: { "kubernetes.io/os": "linux" },
                    containers: [{ env: [{ name: "PRIVATE", value: "do-not-publish-pod-spec" }] }],
                  },
                  status: {
                    phase: "Pending",
                    conditions: [
                      {
                        type: "PodScheduled",
                        status: "False",
                        reason: "Unschedulable",
                        message: "0/2 nodes are available: untolerated disk-pressure taint",
                      },
                    ],
                    containerStatuses: [
                      {
                        name: "local-path-provisioner",
                        ready: false,
                        restartCount: 3,
                        state: { waiting: { reason: "CrashLoopBackOff" } },
                      },
                    ],
                  },
                },
              ],
            }),
          );
        }
        if (
          equals(args.slice(6), ["logs", "deployment/local-path-provisioner", "--tail=30"]) ||
          equals(args.slice(6), [
            "logs",
            "deployment/local-path-provisioner",
            "--tail=30",
            "--previous",
          ])
        ) {
          return finish("Error starting daemon: fixture configuration rejected\n");
        }
      }
    }
  }
  throw new Error("Unexpected external command: " + command + " " + JSON.stringify(args));
}

// A fake command for this fixture's server; see fixture-command-server.ts.
export function commandShim(
  options: Omit<Parameters<typeof fixtureCommandShim>[0], "forwardedEnv">,
) {
  return fixtureCommandShim({ ...options, forwardedEnv });
}

// One server per fixture, writing to the fixture directory root.
export async function startFixtureCommandServer({ root, hungCommandExitMs }: FixtureServerOptions) {
  assert.ok(Number.isSafeInteger(hungCommandExitMs));
  assert.ok(typeof root === "string" && root.length > 0);
  const store = createStateStore();
  const postgresServers: PostgresRegistry = new Map();
  const server = await startCommandServer({
    forwardedEnv,
    handle: (request) =>
      fakeCommand({ ...request, root, store, postgresServers, hungCommandExitMs }),
  });
  return {
    ...server,
    close: async () => {
      await Promise.all([...postgresServers.values()].map((postgres) => postgres.close()));
      await server.close();
    },
  };
}
