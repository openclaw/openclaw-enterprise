import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fsPromises, { mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentRevision } from "@openclaw-enterprise/contracts";
import {
  createGatewayApiKeyReader,
  createWorkspaceFilesAccess,
  readWorkspaceFilesApiKey,
  validateGatewayApiKeyPath,
  validateWorkspaceFilesApiKeyPath,
} from "../../apps/controller/src/composition/workspace-files.ts";
import type { ControllerWorkspaceFileReadRequest } from "../../apps/controller/src/gateway/contracts.ts";
import { createReadyComputeDriver } from "../helpers/development.ts";
import { createInstallationDriverConfiguration as installation } from "../helpers/installation-driver-configuration.ts";
import { compileCacheEnvironment } from "../helpers/compile-cache.ts";
import { jsonEvent, requireLogRecord } from "../helpers/json-lines.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const namespaceId = "ns_00000000-0000-4000-8000-000000000001";
const agentId = "agt_00000000-0000-4000-8000-000000000001";

async function tempPath(t: TestContext, basename: string, contents: string) {
  const directory = await temporaryDirectory(t, "occ-gateway-api-key-");
  const path = join(directory, basename);
  await writeFile(path, contents, "utf8");
  return path;
}

async function projectedSecretKeyPath(t: TestContext, contents: string) {
  const directory = await temporaryDirectory(t, "occ-projected-gateway-api-key-");
  const revisionDirectory = "..2026_09_01_00_00_00.000000001";
  await mkdir(join(directory, revisionDirectory));
  await writeFile(join(directory, revisionDirectory, "gateway-api-key"), contents, "utf8");
  await symlink(revisionDirectory, join(directory, "..data"));
  await symlink("..data/gateway-api-key", join(directory, "gateway-api-key"));
  return { directory, path: join(directory, "gateway-api-key") };
}

async function rotateProjectedSecretKey(
  projected: Awaited<ReturnType<typeof projectedSecretKeyPath>>,
  contents: string,
) {
  const revisionDirectory = `..2026_09_01_00_00_00.${Math.random().toString(16).slice(2)}`;
  await mkdir(join(projected.directory, revisionDirectory));
  await writeFile(
    join(projected.directory, revisionDirectory, "gateway-api-key"),
    contents,
    "utf8",
  );
  await symlink(revisionDirectory, join(projected.directory, "..data_tmp"));
  await rename(join(projected.directory, "..data_tmp"), join(projected.directory, "..data"));
}

const computeDriverId = "compute-workspace-files";

const revision: AgentRevision = {
  id: "rev_00000000-0000-4000-8000-000000000001",
  namespaceId,
  agentId,
  development: true,
  revision: 1,
  backendId: "provider-test",
  configurationId: "cfg_00000000-0000-4000-8000-000000000001",
  configurationKind: "agent",
  configurationGeneration: 1,
  configuration: {},
  gatewayManagedMode: false,
  harness: {
    id: "test-harness",
    version: "1.0.0",
    mode: "embedded",
    overrides: {},
    configuration: {},
  },
  harnessAuth: { method: "runtime" },
  executionAdmission: { version: 2, mode: "unprotected" },
  compute: { id: computeDriverId, implementation: "deterministic-test" },
  servicePrincipalId: "sp-workspace-files",
  createdAt: new Date(0).toISOString(),
};

function readRequest(): ControllerWorkspaceFileReadRequest {
  return {
    revision,
    filename: "AGENTS.md",
    signal: new AbortController().signal,
    deadline: new Date(Date.now() + 100),
  };
}

test("workspace-files API key parser accepts one mounted key and re-reads rotations", async (t) => {
  const path = await tempPath(t, "gateway-api-key", "key-without-newline");

  await validateWorkspaceFilesApiKeyPath(path);
  assert.equal(await readWorkspaceFilesApiKey(path), "key-without-newline");

  await writeFile(path, "rotated-key", "utf8");
  assert.equal(await readWorkspaceFilesApiKey(path), "rotated-key");
});

test("workspace-files API key parser follows projected Secret symlink rotations", async (t) => {
  const projected = await projectedSecretKeyPath(t, "projected-key");

  await validateWorkspaceFilesApiKeyPath(projected.path);
  assert.equal(await readWorkspaceFilesApiKey(projected.path), "projected-key");

  await rotateProjectedSecretKey(projected, "projected-rotated-key");
  assert.equal(await readWorkspaceFilesApiKey(projected.path), "projected-rotated-key");
});

test("workspace-files API key reader reloads rapid in-place and projected rotations", async (t) => {
  const path = await tempPath(t, "gateway-api-key", "first-key");
  const currentKey = createGatewayApiKeyReader(path);
  assert.equal(await currentKey(), "first-key");
  // Same-sized immediate overwrite: metadata timestamps may stay on the same tick.
  await writeFile(path, "later-key", "utf8");
  assert.equal(await currentKey(), "later-key");

  const projected = await projectedSecretKeyPath(t, "projected-key");
  const currentProjectedKey = createGatewayApiKeyReader(projected.path);
  assert.equal(await currentProjectedKey(), "projected-key");
  await rotateProjectedSecretKey(projected, "projected-rotated-key");
  assert.equal(await currentProjectedKey(), "projected-rotated-key");
});

test("workspace-files API key reader caches settled keys, collapses concurrent reads, and fails closed", async (t) => {
  // Advance Date so initial files appear settled past the 2-second metadata guard.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  const path = await tempPath(t, "gateway-api-key", "first-key");
  const openSpy = t.mock.method(fsPromises, "open");
  const opensFor = (targetPath: string) =>
    openSpy.mock.calls.filter((call) => call.arguments[0] === targetPath).length;

  const currentKey = createGatewayApiKeyReader(path);
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => currentKey()));
  assert.deepEqual(concurrent, Array(8).fill("first-key"));
  assert.equal(opensFor(path), 1);
  assert.equal(await currentKey(), "first-key");
  assert.equal(opensFor(path), 1);

  await delay(50);
  await writeFile(path, "later-key", "utf8");
  assert.equal(await currentKey(), "later-key");
  assert.equal(opensFor(path), 2);
  assert.equal(await currentKey(), "later-key");
  assert.equal(opensFor(path), 2);

  await delay(50);
  await writeFile(path, "later key", "utf8");
  await assert.rejects(currentKey(), /invalid/i);
  await rm(path);
  await assert.rejects(currentKey(), { code: "ENOENT" });

  const projected = await projectedSecretKeyPath(t, "projected-key");
  const currentProjectedKey = createGatewayApiKeyReader(projected.path);
  assert.equal(await currentProjectedKey(), "projected-key");
  assert.equal(opensFor(projected.path), 1);
  assert.equal(await currentProjectedKey(), "projected-key");
  assert.equal(opensFor(projected.path), 1);
  await rotateProjectedSecretKey(projected, "projected-rotated-key");
  assert.equal(await currentProjectedKey(), "projected-rotated-key");
  assert.equal(opensFor(projected.path), 2);
  assert.equal(await currentProjectedKey(), "projected-rotated-key");
  assert.equal(opensFor(projected.path), 2);
});

test("workspace-files API key reader does not join an older pending load across rotation", async (t) => {
  // Advance Date so initial file is settled and eligible for generation-matched sharing.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  const projected = await projectedSecretKeyPath(t, "old-pending-key");
  const currentKey = createGatewayApiKeyReader(projected.path);

  const realOpen = fsPromises.open.bind(fsPromises);
  const firstOpenEntered = Promise.withResolvers<void>();
  const releaseFirstOpen = Promise.withResolvers<void>();
  let pausedFirstOpen = false;
  t.mock.method(fsPromises, "open", async (...args: Parameters<typeof fsPromises.open>) => {
    const handle = await realOpen(...args);
    if (!pausedFirstOpen && args[0] === projected.path) {
      pausedFirstOpen = true;
      firstOpenEntered.resolve();
      await releaseFirstOpen.promise;
    }
    return handle;
  });

  // Start a load against the old file generation and pause while it holds the old FD open.
  const firstRead = currentKey();
  await firstOpenEntered.promise;

  // Rotate the projected symlink while the first load is still pending, then start a new read.
  await rotateProjectedSecretKey(projected, "new-rotated-key");
  assert.equal(await currentKey(), "new-rotated-key");

  // Letting the slower pre-rotation load finish must not clobber the newer cached key.
  releaseFirstOpen.resolve();
  assert.equal(await firstRead, "old-pending-key");
  assert.equal(await currentKey(), "new-rotated-key");
});

test("workspace-files API key parser rejects missing, relative, empty, whitespace, and oversized files", async (t) => {
  const missing = join(await temporaryDirectory(t, "occ-missing-key-"), "gateway-api-key");
  assert.throws(() => validateGatewayApiKeyPath("gateway-api-key"), /absolute/i);
  await assert.rejects(validateWorkspaceFilesApiKeyPath("gateway-api-key"), /unavailable|invalid/i);
  await assert.rejects(validateWorkspaceFilesApiKeyPath(missing), /unavailable|invalid/i);

  for (const [basename, contents] of [
    ["empty", ""],
    ["spaces", "   "],
    ["leading-space", " key"],
    ["trailing-space", "key "],
    ["embedded-space", "ke y"],
    ["nul", "key\u0000"],
    ["tab", "key\tvalue"],
    ["non-ascii", "keyé"],
    ["one-newline", "key\n"],
    ["two-newlines", "key\n\n"],
    ["carriage-return", "key\r\n"],
    ["oversized", "k".repeat(4 * 1024 + 1)],
  ] as const) {
    await assert.rejects(
      readWorkspaceFilesApiKey(await tempPath(t, basename, contents)),
      /invalid/i,
      basename,
    );
  }
});

test("workspace-files access resolves native gateway endpoints through the selected Compute Driver", async (t) => {
  const path = await tempPath(t, "gateway-api-key", "native-key");
  const endpoints: AgentRevision[] = [];
  const access = createWorkspaceFilesAccess(
    createReadyComputeDriver(computeDriverId, {
      getGatewayEndpoint(candidate) {
        endpoints.push(candidate);
        if (candidate.namespaceId !== namespaceId || candidate.agentId !== agentId) {
          return undefined;
        }
        return "https://gateway.example/openclaw";
      },
    }),
    path,
  );

  assert.deepEqual(await access.read(readRequest()), { status: "unavailable" });
  assert.equal(endpoints.length, 1);
  const [candidate] = endpoints;
  assert.ok(candidate);
  assert.equal(candidate.namespaceId, namespaceId);
  assert.equal(candidate.agentId, agentId);
});

test("workspace-files access reports unavailable when the Compute Driver has no native endpoint", async (t) => {
  const access = createWorkspaceFilesAccess(
    createReadyComputeDriver(computeDriverId),
    await tempPath(t, "key", "native-key"),
  );

  assert.deepEqual(await access.read(readRequest()), { status: "unavailable" });
});

test("workspace-files access maps rotated missing API-key files to unavailable after startup", async (t) => {
  const path = await tempPath(t, "gateway-api-key", "native-key");
  const access = createWorkspaceFilesAccess(
    createReadyComputeDriver(computeDriverId, {
      getGatewayEndpoint() {
        return "wss://gateway.example/openclaw";
      },
    }),
    path,
  );
  await rm(path);

  assert.deepEqual(await access.read(readRequest()), { status: "unavailable" });
});

async function expectStartupDiagnostic(
  t: TestContext,
  workspaceEnvironment: NodeJS.ProcessEnv,
  code: string,
): Promise<void> {
  const installationPath = await tempPath(t, "installation.yaml", JSON.stringify(installation()));

  const server = spawnSync(process.execPath, ["apps/controller/src/server.mjs"], {
    cwd: process.cwd(),
    env: {
      ...compileCacheEnvironment,
      PATH: process.env.PATH,
      NODE_ENV: "production",
      OCC_CONFIG_PATH: installationPath,
      OCC_HOST: "192.0.2.10",
      OCC_PORT: "8080",
      OCC_AUTH_SECRET: "production-auth-secret-with-at-least-32-characters",
      OCC_AUTH_BASE_URL: "https://console.oce.example.test",
      OCC_AGENT_NATIVE_ADMIN_DOMAIN: "agents.oce.example.test",
      OCC_DATABASE_URL: "postgresql://127.0.0.1:1/occ",
      ...workspaceEnvironment,
    },
    encoding: "utf8",
    timeout: 10_000,
  });

  assert.ifError(server.error);
  assert.equal(server.status, 1);
  assert.equal(
    requireLogRecord(jsonEvent(server.stderr, "startup-error", { strict: true })).code,
    code,
  );
  assert.doesNotMatch(server.stderr, /ECONNREFUSED|PostgreSQL|database/i);
}

test("workspace-files server startup validates API-only key configuration before database access", async (t) => {
  const gatewayApiKeyPath = await tempPath(t, "gateway-api-key", " ");
  await expectStartupDiagnostic(
    t,
    { OCC_GATEWAY_API_KEY_PATH: gatewayApiKeyPath },
    "GATEWAY_API_KEY_UNAVAILABLE",
  );
});

test("workspace-files server startup rejects the removed endpoint-map environment", async (t) => {
  await expectStartupDiagnostic(
    t,
    { OCC_WORKSPACE_FILES_CONFIG_PATH: "/etc/openclaw/workspace-files/workspace-files.yaml" },
    "WORKSPACE_FILES_CONFIG_REMOVED",
  );
});
