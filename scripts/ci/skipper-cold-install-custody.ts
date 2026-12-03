import assert from "node:assert/strict";
import { lstat, realpath, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

type ColdInstallSelection = {
  checkout: string;
  sourceSha: string;
  stateDirectory: string;
  cluster: string;
  database: string;
  dockerHost: string | undefined;
  dockerContext: string | undefined;
  dockerId: string;
  registryId: string;
  modelDirectory: string;
};

// Write before occ dev up can create a state directory, cluster or install key.
export async function recordColdInstallIntent(path: string, input: ColdInstallSelection) {
  assert.equal(input.dockerContext, undefined, "select one local Docker Unix endpoint explicitly");
  const dockerHost = input.dockerHost;
  assert.ok(
    typeof dockerHost === "string" && dockerHost.startsWith("unix:///"),
    "the manual fixture requires a local Docker socket",
  );
  assert.ok(input.dockerId.length > 0);
  assert.match(input.sourceSha, /^[0-9a-f]{40}$/u);
  assert.match(input.cluster, /^occ-dev-skipper-[0-9a-f]{12}$/u);
  assert.match(input.registryId, /^[0-9a-f]{64}$/u);
  const socket = await realpath(dockerHost.slice("unix://".length));
  const metadata = await stat(socket, { bigint: true });
  assert.ok(metadata.isSocket(), "Docker endpoint must name a local socket");
  const state = await lstat(input.stateDirectory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") {
      throw error;
    }
  });
  assert.equal(state, undefined, "the exact state directory must be absent before install");
  await writeFile(
    path,
    JSON.stringify(
      {
        ...input,
        checkout: await realpath(input.checkout),
        stateFile: join(input.stateDirectory, "state.json"),
        socket,
        socketIdentity: { dev: String(metadata.dev), ino: String(metadata.ino) },
        ports: [5000, 6443, 3000, 8443],
        startedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + "\n",
    { flag: "wx", mode: 0o600, flush: true },
  );
}

export async function settleSkipperInstall(
  cleanup: (() => Promise<unknown>)[],
  cold?: {
    bound: boolean;
    installInvoked: boolean;
    completed: boolean;
    stopForward: () => Promise<unknown>;
  },
  reportFailure: (error: unknown) => void = (error) => {
    throw error;
  },
) {
  if (cold && (!cold.bound || (cold.installInvoked && !cold.completed))) {
    // A killed installer or runner can leave a subprocess or admitted write.
    await cold.stopForward();
    return "held" as const;
  }
  for (const release of cleanup.reverse()) {
    try {
      await release();
    } catch (error) {
      reportFailure(error);
    }
  }
  return "returned" as const;
}
