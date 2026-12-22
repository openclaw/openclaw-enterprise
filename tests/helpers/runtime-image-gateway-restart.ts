// The embedded Gateway restart after an unclean stop, shared by
// runtime-image-gateway-unclean-restart.test.ts (Docker and Kubernetes recovery,
// Image Runtime Startup 2) and runtime-image-gateway-retained-state.test.ts
// (operator-confirmed recovery, Image Runtime Startup). Each case takes about a
// minute of Gateway starts and first turns, so CI runs them in two lanes rather
// than one after another in one. It starts the wrapper through the same scenario
// helper as the startup probe files.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  INITIALIZE_EMBEDDED_GATEWAY_OWNER,
  type GatewayPidNamespace,
} from "../../apps/controller/src/drivers/compute/embedded-gateway-owner.ts";
import type { EmbeddedContainerInspect } from "../../apps/controller/src/drivers/compute/docker/embedded-gateway-recovery.ts";
import { DockerComputeDriver } from "../../apps/controller/src/drivers/compute/docker/index.ts";
import { imageSmokeTimeoutMultiplier } from "./image-smoke-timeout.ts";
import { assertGatewayFirstTurnMemory, gatewayMemoryPeak } from "./runtime-image-memory.ts";
import { runDocker } from "./runtime-image-docker.ts";
import { hasDeferredAgentIntegrityGate } from "./runtime-image-gateway-observations.ts";
import { image, imageTestOptions, gatewayStateVolume } from "./runtime-image-startup.ts";
import {
  runStartupProbeScenario,
  withStartupProbeEvidence,
} from "./runtime-image-startup-probe.ts";
import {
  observedValue,
  phaseAt,
  type StartupProbeSnapshot,
} from "./runtime-image-startup-probe-observation.ts";

// The probe files' one-core cap kept the Gateway CPU-throttled for these whole
// cases; the production example allows up to four cores.
const restartGatewayCpus = "2";

type Recovery = "Docker" | "Kubernetes" | "operator";
type FirstTurnResult =
  | { status: number; content?: string; body: string; error?: never }
  | { error: string; status?: never; content?: never; body?: never };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Runs in the Gateway container: waits for the runtime readiness endpoint the
// kubelet probes, then sends one chat turn at once, as a client does on the
// first message after Start. Prints the turn's outcome as JSON.
type TurnOptions = { prompt?: string; sessionKey?: string; workspaceValue?: string };

async function firstTurnAfterReadiness({
  budgetMs,
  prompt = "Reply with READY.",
  sessionKey,
  workspaceValue,
}: TurnOptions & { budgetMs: number }): Promise<void> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    try {
      const readiness = await fetch("http://127.0.0.1:18791/readyz", {
        signal: AbortSignal.timeout(2_000),
      });
      if (readiness.status === 200) {
        break;
      }
    } catch {
      // The status server is not listening yet.
    }
    if (Date.now() > deadline) {
      process.stdout.write(JSON.stringify({ error: "the Gateway did not become ready" }));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  // Native startup returns 503 while an Agent database still awaits inspection.
  // Check it once when Compute first reports ready, before attempting the turn.
  const startup = await fetch("http://127.0.0.1:8080/startupz", {
    signal: AbortSignal.timeout(2_000),
  });
  if (startup.status !== 200) {
    process.stdout.write(
      JSON.stringify({ error: "Native startup at Compute readiness: " + startup.status }),
    );
    return;
  }
  if (workspaceValue !== undefined) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile("/home/node/workspace/gateway-history.txt", workspaceValue);
  }
  const response = await fetch("http://127.0.0.1:8080/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.OPENCLAW_GATEWAY_PASSWORD}`,
      "content-type": "application/json",
      ...(sessionKey === undefined ? {} : { "x-openclaw-session-key": sessionKey }),
    },
    body: JSON.stringify({
      model: "openclaw/default",
      stream: false,
      messages: [{ role: "user", content: prompt }],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  let content: string | undefined;
  try {
    const payload: unknown = JSON.parse(text);
    if (typeof payload === "object" && payload !== null && "choices" in payload) {
      const choices: unknown = payload.choices;
      if (Array.isArray(choices)) {
        const choice: unknown = choices[0];
        if (typeof choice === "object" && choice !== null && "message" in choice) {
          const message: unknown = choice.message;
          if (
            typeof message === "object" &&
            message !== null &&
            "content" in message &&
            typeof message.content === "string"
          ) {
            content = message.content;
          }
        }
      }
    }
  } catch {
    // A refused turn's body need not be JSON; the status and body are reported.
  }
  process.stdout.write(
    JSON.stringify({ status: response.status, content, body: text.slice(0, 1_000) }),
  );
}

async function sendFirstTurn(
  containerName: string,
  options: TurnOptions = {},
): Promise<FirstTurnResult> {
  const budgetMs = 240_000 * imageSmokeTimeoutMultiplier;
  const { stdout } = await inGatewayContainer(
    containerName,
    firstTurnAfterReadiness,
    { budgetMs, ...options },
    budgetMs + 120_000,
  );
  const result: unknown = JSON.parse(stdout);
  assert.ok(isRecord(result), "the first-turn probe must return a JSON object");
  if (typeof result.error === "string") {
    return { error: result.error };
  }
  assert.ok(typeof result.status === "number", "the first-turn probe must report an HTTP status");
  assert.ok(typeof result.body === "string", "the first-turn probe must report the response body");
  assert.ok(
    result.content === undefined || typeof result.content === "string",
    "the first-turn probe content must be a string",
  );
  return result.content === undefined
    ? { status: result.status, body: result.body }
    : { status: result.status, content: result.content, body: result.body };
}

async function recoverStoppedGateway(gatewayId: string): Promise<void> {
  // The test owns this private volume. Act as its operator only after Docker
  // confirms the exact former owner stopped. Reuse its read-only fixture config
  // and writable state so OC inspects the same locks the replacement will see.
  const command = [
    "run",
    "--rm",
    "--network",
    "none",
    "--user",
    "1000:1000",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--volumes-from",
    gatewayId,
    "--tmpfs",
    "/tmp:size=64m,uid=1000,gid=1000,mode=1777",
    "--env",
    "HOME=/home/node",
    "--env",
    "OPENCLAW_STATE_DIR=/home/node/.openclaw",
    "--env",
    "OPENCLAW_CONFIG_PATH=/etc/openclaw/openclaw.json",
    "--entrypoint",
    "node",
    image,
    "/app/openclaw.mjs",
    "gateway",
    "recover-lock",
    "--json",
  ];
  const { stdout: inspection } = await runDocker(command);
  const inspected: unknown = JSON.parse(inspection);
  assert.ok(isRecord(inspected), "Gateway lock inspection must return a JSON object");
  const { present, confirmation } = inspected;
  assert.equal(present, true, "the hard stop must leave Gateway ownership records");
  assert.ok(typeof confirmation === "string", "Gateway lock inspection must report a confirmation");
  assert.match(confirmation, /^[a-f0-9]{64}$/);
  const { stdout: recovery } = await runDocker([...command, "--confirm", confirmation]);
  const recovered: unknown = JSON.parse(recovery);
  assert.ok(isRecord(recovered), "Gateway lock recovery must return a JSON object");
  assert.equal(recovered.recovered, true);
}

// This scenario exercises the Docker Compute handoff on the real container
// started by the probe helper, so it uses the driver's internal handoff methods.
async function gatewayContainer(compute: DockerComputeDriver, containerName: string) {
  const container: EmbeddedContainerInspect | undefined = await compute["container"](containerName);
  assert.ok(container, "Docker must confirm the Gateway container exists");
  return container;
}

async function assertDeferredIntegrityGate(containerName: string, output: string): Promise<void> {
  if (hasDeferredAgentIntegrityGate(output)) {
    return;
  }

  // The startup worker can exit before Node forwards its last stderr writes.
  // The volume also holds the predecessor's logs, so only use the replacement's records.
  const { stdout } = await runDocker([
    "exec",
    containerName,
    "sh",
    "-ec",
    `hostname
sed -n '/agent database integrity gate/p' "$OPENCLAW_STATE_DIR"/logs/openclaw-*.log`,
  ]);
  const [hostname] = stdout.split("\n", 1);
  assert.ok(hostname, "the replacement Gateway must have a hostname");
  assert.ok(
    hasDeferredAgentIntegrityGate(stdout, hostname),
    "the replacement Gateway must report a deferred, pending integrity gate for main",
  );
}

// Finding 2185: a Gateway Pod went Ready while OpenClaw was still inspecting
// the agent database its previous process left without a release, and the
// first chat turn after Start got HTTP 500. A Gateway killed without its
// SIGTERM drain (OOM kill, node loss) leaves the same lease. Its restart on the
// same state must stay unready until the agent takes turns.
//
// `recovery` selects how the restart recovers the killed owner: "Docker" (the
// Docker Compute handoff), "Kubernetes" (a restarted container in the same Pod)
// or "operator" (operator-confirmed lock recovery).
export function uncleanStopRestartTest(
  recovery: Recovery,
  title: string,
  { midTurnCrash = false, workspaceHistory = false } = {},
): void {
  test(title, { ...imageTestOptions, timeout: 900_000 }, async (t) => {
    assert.ok(image !== undefined, "the runtime image must be selected");
    const mountPath = recovery === "Docker" ? "/home/node/.openclaw" : "/home/node";
    const volume = await gatewayStateVolume(t, mountPath);
    const stateMount =
      recovery === "Docker"
        ? { stateVolume: volume, homeVolume: undefined }
        : { stateVolume: undefined, homeVolume: volume };
    // The named mounts give two Docker containers the lifetime and mount
    // permissions of one Pod's two emptyDirs. A real PID namespace dies on kill.
    const podOwner =
      recovery === "Kubernetes"
        ? {
            verifier: await gatewayStateVolume(t, "/run/oce-gateway-owner-key"),
            scratch: await gatewayStateVolume(t, "/run/oce-gateway-owner-start"),
          }
        : undefined;
    if (podOwner) {
      await runDocker([
        "run",
        "--rm",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--user",
        "1000:1000",
        "-v",
        podOwner.verifier + ":/run/oce-gateway-owner-key",
        "-v",
        podOwner.scratch + ":/run/oce-gateway-owner-start",
        "--entrypoint",
        "node",
        image,
        "-e",
        INITIALIZE_EMBEDDED_GATEWAY_OWNER,
      ]);
    }
    // The first Gateway answers a turn before the crash so its agent database
    // already holds a lease.
    let firstTurn: FirstTurnResult | undefined;
    let terminatedGatewayNamespace: GatewayPidNamespace | undefined;
    const compute =
      recovery === "Docker"
        ? new DockerComputeDriver({ images: { gateway: image, agent: image } })
        : undefined;
    const gatewayManagedMode = recovery === "Kubernetes";
    const heldPrompt = midTurnCrash ? "OCE_GATEWAY_CRASH_TEST" : undefined;
    const sessionKey = "agent:main:gateway-restart-history";
    const workspaceValue = workspaceHistory
      ? "workspace-history-" + randomBytes(16).toString("hex")
      : undefined;
    const first = await runStartupProbeScenario(t, {
      terminatedGatewayNamespace: undefined,
      kind: "gateway",
      mode: "answer",
      heldPrompt,
      workspaceHistory,
      ...stateMount,
      podOwner,
      gatewayManagedMode,
      cpus: restartGatewayCpus,
      until: ({ events }: StartupProbeSnapshot) => events.some(observedValue("ready", true)),
      act: async ({ containerName }: { containerName: string }) => {
        firstTurn = await sendFirstTurn(
          containerName,
          workspaceValue === undefined
            ? {}
            : {
                sessionKey,
                workspaceValue,
                prompt: "Read gateway-history.txt and report its value.",
              },
        );
        if (compute) {
          await compute["rememberEmbeddedGateway"](
            containerName,
            await gatewayContainer(compute, containerName),
            volume,
          );
        }
      },
    });
    await withStartupProbeEvidence(first, async () => {
      assert.equal(firstTurn?.status, 200, `first Gateway turn: ${JSON.stringify(firstTurn)}`);
      assert.equal(
        firstTurn?.content,
        workspaceValue === undefined ? "READY" : `Read ${workspaceValue}`,
      );
    });
    // OpenClaw starts most of its worker threads on the first turn, which sets
    // the Gateway's memory high-water mark (finding 2700). The peak includes the
    // turn client above, which runs in the same container.
    await assertGatewayFirstTurnMemory(t, await gatewayMemoryPeak(first.containerName));
    const { stdout: id } = await runDocker(["inspect", "--format", "{{.Id}}", first.containerName]);
    const gatewayId = id.trim();
    if (heldPrompt === undefined) {
      await runDocker(["kill", "--signal", "KILL", gatewayId]);
      const stopped = await runDocker(["wait", gatewayId]);
      assert.equal(stopped.stdout.trim(), "137", "Docker must confirm the killed Gateway exited");
    } else {
      await interruptGatewayTurn(first, heldPrompt);
    }
    if (compute) {
      await compute["removeGateway"](
        first.containerName,
        await gatewayContainer(compute, first.containerName),
      );
      terminatedGatewayNamespace = await compute["takeEmbeddedGatewayHandoff"](
        first.containerName,
        volume,
      );
      assert.ok(terminatedGatewayNamespace, "Engine must confirm the same container stopped");
    } else if (recovery === "operator") {
      await recoverStoppedGateway(gatewayId);
    }
    // The restart's first turn goes out as soon as the runtime reports ready.
    let turn: FirstTurnResult | undefined;
    let freshTurn: FirstTurnResult | undefined;
    // The original HTTP client disconnected. The Gateway can still resume its
    // stored turn after readiness, so let the provider answer resumed work too.
    const restarted = await runStartupProbeScenario(t, {
      terminatedGatewayNamespace,
      kind: "gateway",
      mode: "answer",
      workspaceHistory,
      ...stateMount,
      podOwner,
      gatewayManagedMode,
      cpus: restartGatewayCpus,
      until: ({ phases }: StartupProbeSnapshot) => phaseAt(phases, "native-spawn") !== undefined,
      act: async ({ containerName }: { containerName: string }) => {
        // A failed exec is reported with the wrapper output below.
        const continuation = { prompt: "Report the retained workspace result." };
        turn = await sendFirstTurn(
          containerName,
          workspaceHistory ? { ...continuation, sessionKey } : {},
        ).catch((error: unknown) => ({
          error: error instanceof Error ? error.message : String(error),
        }));
        if (workspaceHistory && turn.status === 200) {
          // The same replacement can serve a fresh session, but that session lacks prior tool history.
          freshTurn = await sendFirstTurn(containerName, {
            ...continuation,
            sessionKey: "agent:main:gateway-restart-fresh",
          });
        }
      },
    });
    await withStartupProbeEvidence(restarted, async () => {
      // Before the fix: HTTP 500 {"error":{"message":"internal error"}}.
      assert.equal(turn?.status, 200, `first turn after restart: ${JSON.stringify(turn)}`);
      assert.equal(
        turn?.content,
        workspaceValue === undefined ? "READY" : `Retained ${workspaceValue}`,
      );
      if (workspaceHistory) {
        assert.equal(freshTurn?.status, 200);
        assert.equal(freshTurn?.content, "History missing");
      }
      if (!midTurnCrash) {
        if (recovery !== "operator") {
          assert.match(restarted.snapshot.output, /"recovered"\s*:\s*true/);
        }
        // Killing the entire container leaves the database lease unproven.
        // The replacement detects it whether startup inspection finishes in the foreground or background.
        assert.match(restarted.snapshot.output, /previous release not observed/);
        await assertDeferredIntegrityGate(restarted.containerName, restarted.snapshot.output);
      }
      if (gatewayManagedMode) {
        // The launcher sets these only on its native Gateway child, including after a restart.
        await runDocker([
          "exec",
          restarted.containerName,
          "sh",
          "-ec",
          String.raw`pid=$(pgrep -of '^openclaw-gateway([[:space:]]|$)|^([^[:space:]]*/)?node /app/openclaw\.mjs gateway([[:space:]]|$)')
  for flag do
  tr '\0' '\n' < "/proc/$pid/environ" | grep -Fxq "$flag" || { echo "Missing $flag" >&2; exit 1; }
  done`,
          "sh",
          "OPENCLAW_CONFIG_READONLY=1",
          "OPENCLAW_DISABLE_GATEWAY_LOCAL_TERMINALS=1",
          "OPENCLAW_DISABLE_CRON_HOST_EXECUTION=1",
        ]);
      }
    });
  });
}

// Finding 3257: an in-place upgrade stopped a Gateway 11 s after its Pod started,
// and its replacement Pod on the same state never became ready. OpenClaw takes
// its state lock before it installs its SIGTERM handler, so a stop in that
// window ended the native Gateway with the lock held, and a Gateway in another
// PID namespace cannot verify that holder. Its wrapper, the holder's parent in
// the same namespace, now releases the records of the exited process.
const gatewayStateLock = "/home/node/.openclaw/tmp/openclaw-1000/gateway.state.lock";

async function interruptGatewayTurn(
  scenario: Awaited<ReturnType<typeof runStartupProbeScenario>>,
  prompt: string,
): Promise<void> {
  const { containerName, sidecar, wrapper, collect, exited } = scenario;
  const auth = wrapper.environment.find((entry: string) =>
    entry.startsWith("OPENCLAW_GATEWAY_PASSWORD="),
  );
  assert.ok(auth);
  const password = auth.slice("OPENCLAW_GATEWAY_PASSWORD=".length);
  const budgetMs = 60_000 * imageSmokeTimeoutMultiplier;
  // The provider sidecar shares the Gateway's loopback and outlives its container,
  // so the HTTP client can observe the interrupted response independently.
  const request = inGatewayContainer(
    sidecar,
    async ({ prompt, password, timeoutMs }) => {
      try {
        const response = await fetch("http://127.0.0.1:8080/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${password}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: "openclaw/default",
            stream: false,
            messages: [{ role: "user", content: prompt }],
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        await response.arrayBuffer();
        process.stdout.write(JSON.stringify({ status: response.status }));
      } catch (error) {
        process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.name : "" }));
      }
    },
    { prompt, password, timeoutMs: budgetMs * 2 },
    budgetMs * 2,
  );
  const crash = async () => {
    const deadline = Date.now() + budgetMs;
    while (
      !(await collect()).events.some((event) => "event" in event && event.event === "turn-held")
    ) {
      assert.ok(Date.now() < deadline, "the provider did not receive the controlled turn");
      await delay(50);
    }
    // Kill the serving child named by its state lock. PID 1 must observe the
    // crash and exit on its own. SIGKILL avoids writing a core dump.
    await inGatewayContainer(
      containerName,
      async ({ lockPath }) => {
        const { readFileSync } = await import("node:fs");
        const { pid, role } = JSON.parse(readFileSync(lockPath, "utf8"));
        if (!Number.isSafeInteger(pid) || pid <= 1 || role !== "gateway") {
          throw new Error("The state lock does not name the serving Gateway");
        }
        process.kill(pid, "SIGKILL");
      },
      { lockPath: gatewayStateLock },
      budgetMs,
    );
    assert.ok(await exited(Date.now() + budgetMs), "the wrapper stayed alive after its child died");
    assert.equal((await collect()).exitCode, 1, "the wrapper must signal an unexpected child exit");
  };
  const [{ stdout }] = await Promise.all([request, crash()]);
  assert.deepEqual(JSON.parse(stdout), { error: "TypeError" }, "the client must see a disconnect");
}

// Runs in the Gateway container: stops the native Gateway as soon as its state
// lock names it (with the given role, if any), so the test, not CPU timing,
// decides where startup ends, and reports the lock role it stopped at and
// whether OpenClaw already handled SIGTERM (bit 14 of SigCgt) then.
async function freezeLockHolder({
  lockPath,
  role,
  budgetMs,
}: {
  lockPath: string;
  role: string | null;
  budgetMs: number;
}) {
  const fs = await import("node:fs");
  const mask = (status: string, field: string) =>
    BigInt("0x" + (new RegExp("^" + field + ":\\s*([0-9a-f]+)$", "m").exec(status)?.[1] ?? "0"));
  const deadline = Date.now() + budgetMs;
  for (;;) {
    let pid: unknown;
    let heldRole: unknown;
    try {
      const holder = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (role === null || holder.role === role) {
        pid = holder.pid;
        heldRole = holder.role;
      }
    } catch {
      // Not written yet.
    }
    if (typeof pid === "number" && Number.isSafeInteger(pid) && pid > 1) {
      process.kill(pid, "SIGSTOP");
      for (;;) {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("T")) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      const handlesStop =
        (mask(fs.readFileSync(`/proc/${pid}/status`, "utf8"), "SigCgt") & (1n << 14n)) !== 0n;
      process.stdout.write(JSON.stringify({ pid, role: heldRole ?? null, handlesStop }));
      return;
    }
    if (Date.now() > deadline) {
      process.stdout.write(JSON.stringify({ error: "the native Gateway recorded no state lock" }));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

// Runs in the Gateway container once the Pod stop reached it: waits until the
// wrapper forwarded SIGTERM to the stopped native Gateway, then lets that signal
// act (OpenClaw has no handler yet) or kills the process (it has one). Either
// way the holder ends without releasing its lock. Exit 3: SIGTERM never arrived.
async function endStoppedHolder({
  pid,
  handlesStop,
  budgetMs,
}: {
  pid: number;
  handlesStop: boolean;
  budgetMs: number;
}) {
  const fs = await import("node:fs");
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
    const pending = /^ShdPnd:\s*([0-9a-f]+)$/m.exec(status)?.[1] ?? "0";
    if ((BigInt("0x" + pending) & (1n << 14n)) !== 0n) {
      break;
    }
    if (Date.now() > deadline) {
      process.exitCode = 3;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  process.kill(pid, handlesStop ? "SIGKILL" : "SIGCONT");
}

async function inGatewayContainer<T>(
  containerName: string,
  program: (options: T) => Promise<void>,
  options: T,
  timeoutMs: number,
) {
  return runDocker(
    [
      "exec",
      containerName,
      "node",
      "--input-type=module",
      "-e",
      `await (${program.toString()})(${JSON.stringify(options)});`,
    ],
    { timeout: timeoutMs + 30_000 },
  );
}

const waitingForOwner = /waiting for the previous Gateway to stop/;
const unverifiableOwner = /cannot verify Gateway ownership/;

// The 3257 sequence on one retained state volume: the Pod stop reaches a
// Gateway that holds its state lock mid-startup and ends it, then a new Pod
// (another container: new hostname and PID namespace) starts on that state.
// Role null stops it at its first lock, taken by startup admission (no
// incarnation witness); "gateway" stops it at the lock it serves under.
export function stoppedStarterReplacementTest(title: string, role: string | null): void {
  test(title, { ...imageTestOptions, timeout: 900_000 }, async (t) => {
    assert.ok(image !== undefined, "the runtime image must be selected");
    const volume = await gatewayStateVolume(t, "/home/node");
    const budgetMs = 120_000 * imageSmokeTimeoutMultiplier;
    let holder: { pid: number; handlesStop: boolean } | undefined;
    let frozenRole: unknown;
    const first = await runStartupProbeScenario(t, {
      terminatedGatewayNamespace: undefined,
      kind: "gateway",
      mode: "answer",
      stateVolume: undefined,
      homeVolume: volume,
      podOwner: undefined,
      gatewayManagedMode: false,
      cpus: restartGatewayCpus,
      until: ({ phases }: StartupProbeSnapshot) => phaseAt(phases, "native-spawn") !== undefined,
      act: async ({
        containerName,
        exited,
      }: {
        containerName: string;
        exited: (deadline: number) => Promise<number | undefined>;
      }) => {
        const frozen: unknown = JSON.parse(
          (
            await inGatewayContainer(
              containerName,
              freezeLockHolder,
              { lockPath: gatewayStateLock, role, budgetMs },
              budgetMs,
            )
          ).stdout,
        );
        assert.ok(
          isRecord(frozen) && typeof frozen.pid === "number",
          `the native Gateway must take its state lock: ${JSON.stringify(frozen)}`,
        );
        // Role null must stop startup before the Gateway lock, or both cases
        // would test the same window.
        if (role === null) {
          assert.notEqual(frozen.role, "gateway", "startup admission must lock before the Gateway");
        }
        frozenRole = frozen.role;
        holder = { pid: frozen.pid, handlesStop: frozen.handlesStop === true };
        // The kubelet's Pod stop: SIGTERM to the container's PID 1.
        await runDocker(["kill", "--signal", "TERM", containerName]);
        await inGatewayContainer(
          containerName,
          endStoppedHolder,
          { ...holder, budgetMs },
          budgetMs,
        ).catch(async (error: unknown) => {
          // The holder's end can stop the container, and this exec with it.
          if ((await exited(Date.now() + 10_000)) === undefined) {
            throw error;
          }
        });
        assert.ok(
          (await exited(Date.now() + budgetMs)) !== undefined,
          "the stopped wrapper must exit",
        );
      },
    });
    t.diagnostic(
      `native Gateway stopped at lock role ${JSON.stringify(frozenRole)}, ended ${holder?.handlesStop ? "by SIGKILL (it handled SIGTERM)" : "by SIGTERM before OpenClaw handled it"}`,
    );
    await withStartupProbeEvidence(first, async () => {
      assert.match(first.snapshot.output, /"recovered"\s*:\s*true/);
    });
    const replacement = await runStartupProbeScenario(t, {
      terminatedGatewayNamespace: undefined,
      kind: "gateway",
      mode: "answer",
      stateVolume: undefined,
      homeVolume: volume,
      podOwner: undefined,
      gatewayManagedMode: false,
      cpus: restartGatewayCpus,
      until: ({ events, output }: StartupProbeSnapshot) =>
        events.some(observedValue("ready", true)) || unverifiableOwner.test(output),
      act: undefined,
    });
    await withStartupProbeEvidence(replacement, async () => {
      // A verified stopped predecessor lets the replacement serve without an
      // ownership error. A temporary native wait can still resolve to readiness.
      assert.doesNotMatch(replacement.snapshot.output, unverifiableOwner);
      assert.equal(replacement.snapshot.events.some(observedValue("ready", true)), true);
    });
  });
}

// Fails closed: a Gateway that exits while another container's live Gateway
// holds the state never releases that holder's records, and the holder serves on.
// The contender runs in another Pod (new hostname and PID namespace), so OpenClaw
// refuses on the namespace match, as it did before this release: this pins that
// cross-container refusal. The PID check for a holder in the caller's own
// namespace is covered by OpenClaw's src/infra/gateway-lock-recovery.test.ts.
export function liveHolderKeepsStateTest(title: string): void {
  test(title, { ...imageTestOptions, timeout: 900_000 }, async (t) => {
    assert.ok(image !== undefined, "the runtime image must be selected");
    const volume = await gatewayStateVolume(t, "/home/node");
    const budgetMs = 120_000 * imageSmokeTimeoutMultiplier;
    const scenario = {
      terminatedGatewayNamespace: undefined,
      kind: "gateway",
      mode: "answer",
      stateVolume: undefined,
      homeVolume: volume,
      podOwner: undefined,
      gatewayManagedMode: false,
      cpus: restartGatewayCpus,
    } as const;
    const live = await runStartupProbeScenario(t, {
      ...scenario,
      until: ({ events }: StartupProbeSnapshot) => events.some(observedValue("ready", true)),
      act: undefined,
    });
    const readLock = async () => {
      const { stdout } = await runDocker(["exec", live.containerName, "cat", gatewayStateLock]);
      const lock: unknown = JSON.parse(stdout);
      assert.ok(
        isRecord(lock) && typeof lock.pid === "number",
        "the live Gateway must hold its lock",
      );
      return { pid: lock.pid, ownerId: lock.ownerId };
    };
    const before = await readLock();
    const refused = /does not belong to the supplied namespace/;
    const contender = await runStartupProbeScenario(t, {
      ...scenario,
      until: ({ output, phases }: StartupProbeSnapshot) =>
        phaseAt(phases, "native-spawn") !== undefined && waitingForOwner.test(output),
      act: async ({
        containerName,
        collect,
      }: {
        containerName: string;
        collect: () => Promise<{ output: string; running: boolean }>;
      }) => {
        // Tini runs the wrapper, which runs the waiting native Gateway. Match
        // that process relationship so the test does not depend on the CLI title.
        await runDocker([
          "exec",
          containerName,
          "sh",
          "-ec",
          String.raw`wrapper=$(pgrep -P 1)
pid=$(pgrep -P "$wrapper")
case "$pid" in *[!0-9]*|'') echo "Expected one native Gateway child" >&2; exit 1;; esac
kill -KILL "$pid"`,
        ]);
        const deadline = Date.now() + budgetMs;
        for (;;) {
          const { output, running } = await collect();
          if (refused.test(output) || !running || Date.now() > deadline) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      },
    });
    await withStartupProbeEvidence(contender, async () => {
      // The contender's wrapper asked OpenClaw to release its exited Gateway's
      // records; OpenClaw found the live Gateway's records and kept every lock.
      assert.match(contender.snapshot.output, refused);
      assert.doesNotMatch(contender.snapshot.output, /"recovered"\s*:\s*true/);
    });
    await withStartupProbeEvidence(live, async () => {
      assert.deepEqual(await readLock(), before, "the live Gateway's lock must stay in place");
      const { stdout } = await runDocker([
        "exec",
        live.containerName,
        "node",
        "-e",
        'fetch("http://127.0.0.1:18791/readyz").then((r) => process.stdout.write(String(r.status)))',
      ]);
      assert.equal(stdout, "200", "the live Gateway must keep serving");
    });
  });
}
