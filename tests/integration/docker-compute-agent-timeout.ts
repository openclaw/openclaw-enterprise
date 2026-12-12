import type { DockerComputeDriver } from "../../apps/controller/src/drivers/compute/docker/index.ts";
import { jsonLines } from "../helpers/json-lines.ts";
import { modelProbeDiagnostic } from "../helpers/runtime-model-probe-observation.ts";
import { docker, labelRole } from "./docker-compute-token-retry-engine.ts";

const probeCodes = new Set([
  "READY",
  "AUTHENTICATION_FAILED",
  "MODEL_PROBE_CPU_STARVED",
  "MODEL_PROBE_FAILED",
  "MODEL_PROBE_TIMEOUT",
  "UNAVAILABLE",
]);

async function recordTimeout(error: Error, id: string, running: boolean) {
  // The wrapper can retry the probe. Keep only the last code and fixed Agent phase outcomes.
  const { stderr } = await docker(["logs", "--tail", "64", id], {
    timeoutMs: 2_000,
    // A CLI that ignores SIGTERM can delay cleanup and return stale output as a successful read.
    killSignal: "SIGKILL",
  });
  let probe = "not-observed";
  const phases = [];
  for (const { event, code, container, phase, outcome } of jsonLines(stderr, { lenient: true })) {
    if (event === "codex.model_probe") {
      probe = typeof code === "string" && probeCodes.has(code) ? code : "other";
    }
    if (
      event === "runtime.startup_phase" &&
      container === "agent" &&
      (phase === "model-probe" || phase === "native-spawn") &&
      (outcome === "ok" || outcome === "failed")
    ) {
      phases.push({ phase, outcome });
    }
  }
  const diagnostic = modelProbeDiagnostic(
    { running, output: "", phases, events: [] },
    undefined,
    "outer-timeout",
  );
  Object.defineProperty(error, "openclawCiDiagnostic", { value: { ...diagnostic, probe } });
}

export async function prepareWithAgentTimeoutDiagnostic(
  driver: DockerComputeDriver,
  ...args: Parameters<DockerComputeDriver["prepareRevision"]>
) {
  const [{ namespaceId, agentId, id: revisionId }] = args;
  const agentName = driver["agentContainerName"](namespaceId, agentId, revisionId);
  const owner = Object.entries({
    ...driver["ownershipMetadata"]({ namespaceId, agentId, revisionId }),
    [labelRole]: "agent",
  });
  const wait = driver["waitForHealthyContainer"];
  driver["waitForHealthyContainer"] = async (name) => {
    if (name !== agentName) {
      return wait.call(driver, name);
    }
    // Compute removes the container as soon as its wait rejects. Use only the identity
    // from that wait's last poll, before cleanup, without inspecting a replacement.
    const inspect = driver["container"];
    let last: { id: string; running: boolean } | undefined;
    driver["container"] = async (target) => {
      last = undefined;
      const info = await inspect.call(driver, target);
      const labels = info?.Config?.Labels;
      if (
        target === name &&
        info !== null &&
        typeof info === "object" &&
        "Name" in info &&
        info.Name === "/" + name &&
        typeof info.Id === "string" &&
        /^[a-f0-9]{64}$/.test(info.Id) &&
        typeof info.State?.Running === "boolean" &&
        owner.every(([key, value]) => labels?.[key] === value)
      ) {
        last = { id: info.Id, running: info.State.Running };
      }
      return info;
    };
    try {
      return await wait.call(driver, name);
    } catch (error) {
      if (
        last &&
        error instanceof Error &&
        error.message === `Docker container ${name} readiness timed out.`
      ) {
        // A missing log or a failed diagnostic must never replace the readiness failure.
        await recordTimeout(error, last.id, last.running).catch(() => {});
      }
      throw error;
    } finally {
      Reflect.deleteProperty(driver, "container");
    }
  };
  try {
    return await driver.prepareRevision(...args);
  } finally {
    Reflect.deleteProperty(driver, "waitForHealthyContainer");
  }
}
