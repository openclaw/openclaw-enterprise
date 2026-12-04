import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";

import {
  arrangeProductionTopology,
  assertActualModelTurn,
} from "../tests/helpers/harness-topology-k3d-real.mjs";

const controlUiPort = 18888;
const consolePort = 18889;

export type DemoSignal = "SIGINT" | "SIGTERM";

export type DemoSignalTarget = {
  on(signal: DemoSignal, listener: (signal: DemoSignal) => void): unknown;
  removeListener(signal: DemoSignal, listener: (signal: DemoSignal) => void): unknown;
};

export type DemoStopController = {
  readonly stopping: Promise<void>;
  isStopRequested(): boolean;
  beginTeardown(): void;
  dispose(): void;
};

export const stopRequestedNotice =
  "k3d-demo: stop requested; waiting for current step to finish before teardown...\n";

export const duplicateTeardownNotice =
  "k3d-demo: teardown already in progress; waiting for cleanup to finish...\n";

export function createDemoStopController(options?: {
  target?: DemoSignalTarget;
  writeStderr?: (chunk: string) => unknown;
}): DemoStopController {
  const target = options?.target ?? process;
  const writeStderr = options?.writeStderr ?? ((chunk: string) => process.stderr.write(chunk));
  let resolveStopping!: () => void;
  const stopping = new Promise<void>((resolve) => {
    resolveStopping = resolve;
  });
  let stopRequested = false;
  let teardownStarted = false;
  let stopNoticeLogged = false;
  let duplicateNoticeLogged = false;

  const onSignal = () => {
    if (!stopRequested) {
      stopRequested = true;
      resolveStopping();
    }
    if (teardownStarted) {
      if (!duplicateNoticeLogged) {
        duplicateNoticeLogged = true;
        writeStderr(duplicateTeardownNotice);
      }
      return;
    }
    if (!stopNoticeLogged) {
      stopNoticeLogged = true;
      writeStderr(stopRequestedNotice);
    }
  };

  target.on("SIGINT", onSignal);
  target.on("SIGTERM", onSignal);

  return {
    stopping,
    isStopRequested(): boolean {
      return stopRequested;
    },
    beginTeardown(): void {
      teardownStarted = true;
    },
    dispose(): void {
      target.removeListener("SIGINT", onSignal);
      target.removeListener("SIGTERM", onSignal);
    },
  };
}

export async function runDemoCleanups(cleanups: (() => unknown)[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (!cleanup) {
      continue;
    }
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

async function runStartupAndWait(
  context: {
    after(cleanup: () => unknown): void;
    diagnostic(message: string): void;
  },
  stop: DemoStopController,
  demoStatePath: string,
  harnessId: string,
): Promise<void> {
  assert.ok(harnessId === "codex" || harnessId === "openclaw", "invalid k3d Harness");
  if (stop.isStopRequested()) {
    return;
  }
  const harnessName = harnessId === "codex" ? "Codex" : "native OpenClaw";
  process.stderr.write(`[k3d:demo] Creating a dedicated ${harnessName} Agent and OCC console.\n`);
  const topology = await arrangeProductionTopology(context, "dedicated", undefined, {
    harnessId,
    bindingNegativeControl: false,
    controllerPort: consolePort,
    gatewayPassword: true,
    gatewayPort: controlUiPort,
    workspaceGateway: true,
    credentials: {
      email: process.env.OPENCLAW_DEV_EMAIL || "admin@openclaw.local",
      password: process.env.OPENCLAW_DEV_PASSWORD || "openclaw-development-password",
    },
    nativeOptions: {
      controlUi: {
        enabled: true,
        allowedOrigins: [`http://127.0.0.1:${controlUiPort}`, `http://localhost:${controlUiPort}`],
      },
    },
  });
  if (stop.isStopRequested()) {
    return;
  }
  assert.equal(topology.controllerUrl, `http://127.0.0.1:${consolePort}`);
  assert.equal(topology.gatewayUrl, `http://127.0.0.1:${controlUiPort}`);
  assert.ok(topology.gatewayPassword, "the demo requires a direct Control UI password");
  const { agent, workspaceGateway } = topology;
  assert.ok(workspaceGateway, "the demo requires a workspace gateway");
  assert.ok(agent && typeof agent === "object" && "id" in agent && typeof agent.id === "string");
  await workspaceGateway.connect(topology);
  if (stop.isStopRequested()) {
    return;
  }

  process.stderr.write("[k3d:demo] Running a real model turn before exposing the demo.\n");
  await assertActualModelTurn(topology);
  if (stop.isStopRequested()) {
    return;
  }

  const controlUiUrl = `${topology.gatewayUrl}/`;
  await writeFile(
    demoStatePath,
    `${JSON.stringify({
      namespace: topology.placement,
      namespaceId: topology.namespaceId,
      agentId: agent.id,
      processId: String(process.pid),
      controlUiUrl,
      gatewayPassword: topology.gatewayPassword,
      consoleUrl: `${topology.controllerUrl}/console/agents?namespace=${topology.namespaceId}`,
      consoleUsername: topology.credentials.email,
      consolePassword: topology.credentials.password,
    })}\n`,
    { mode: 0o600 },
  );
  if (stop.isStopRequested()) {
    return;
  }

  process.stdout.write(
    [
      "",
      "OpenClaw",
      `  Control UI:  ${controlUiUrl}`,
      "  Password:    ./scripts/k3d copy openclaw-password",
      "",
      "OpenClaw Control Plane (OCC)",
      `  Console:   ${topology.controllerUrl}/console/agents?namespace=${topology.namespaceId}`,
      `  Username:  ${topology.credentials.email}`,
      "  Password:  ./scripts/k3d copy occ-password",
      "",
      "Kubernetes",
      `  Namespace:     ${topology.placement}`,
      `  Namespace ID:  ${topology.namespaceId}`,
      `  Agent ID:      ${agent.id}`,
      `  Kubeconfig:    ${process.env.OCC_TEST_KUBERNETES_KUBECONFIG}`,
      `  Context:       ${process.env.OCC_TEST_KUBERNETES_CONTEXT}`,
      "",
      "Both consoles are exposed only on loopback. Press Ctrl-C to remove the demo Agent resources.",
      "",
    ].join("\n"),
  );

  const keepAlive = setInterval(() => {}, 60_000);
  try {
    await stop.stopping;
  } finally {
    clearInterval(keepAlive);
  }
}

async function main() {
  const demoStatePath = process.env.OCC_K3D_DEMO_STATE;
  const harnessId = process.env.OCC_K3D_HARNESS ?? "codex";
  assert.ok(demoStatePath, "OCC_K3D_DEMO_STATE is required");
  const cleanups: (() => unknown)[] = [() => rm(demoStatePath, { force: true })];
  const context = {
    after(cleanup: () => unknown): void {
      cleanups.push(cleanup);
    },
    diagnostic(message: string): void {
      process.stderr.write(`[k3d:demo] ${message}\n`);
    },
  };
  const stop = createDemoStopController();
  const failures: unknown[] = [];
  try {
    await runStartupAndWait(context, stop, demoStatePath, harnessId);
  } catch (error) {
    if (!stop.isStopRequested()) {
      failures.push(error);
    }
  } finally {
    stop.beginTeardown();
    try {
      failures.push(...(await runDemoCleanups(cleanups)));
    } finally {
      stop.dispose();
    }
  }
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    throw new AggregateError(failures, "k3d demo or cleanup failed");
  }
  process.stdout.write(
    [
      "k3d demo stopped; demo resources and port-forwards were removed.",
      "Cluster, images, and PostgreSQL remain available.",
      "Restart the demo and port-forwards with: ./scripts/k3d",
      "",
    ].join("\n"),
  );
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
