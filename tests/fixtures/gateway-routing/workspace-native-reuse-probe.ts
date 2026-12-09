import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createWorkspaceFilesAccess } from "../../../apps/controller/src/composition/workspace-files.ts";
import type {
  OpenClawConfigurationDocument,
  OpenClawConfigurationValue,
  Permission,
} from "../../../packages/contracts/src/index.ts";
import { createDevelopmentComputeDriver } from "../../helpers/development.ts";
import {
  createTenantReaderFixture,
  tenantRequest,
  type TenantRequestOptions,
} from "../../helpers/tenant-reader-app.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isConfigurationValue(value: unknown): value is OpenClawConfigurationValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(isConfigurationValue);
  }
  return isConfigurationDocument(value);
}

function isConfigurationDocument(value: unknown): value is OpenClawConfigurationDocument {
  return isRecord(value) && Object.values(value).every(isConfigurationValue);
}

function responseRecord(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

function resourceId(value: unknown): string {
  const { id } = responseRecord(value);
  assert.ok(typeof id === "string");
  return id;
}

function errorCode(payload: unknown): string | undefined {
  const error = isRecord(payload) ? payload.error : undefined;
  return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
}

function statValue(stats: Record<string, number>, key: string): number {
  return stats[key] ?? 0;
}

export type WorkspaceNativeReuseAction =
  | "stats"
  | "arm-drop-read"
  | "arm-drop-write"
  | "disk"
  | "revoke-k1-in-envoy"
  | "revoke-k2-in-envoy";

const endpoint = process.env.OCC_WORKSPACE_PROOF_ENDPOINT;
const keyPath = process.env.OCC_WORKSPACE_PROOF_KEY_PATH;
const agentsJson = process.env.OCC_WORKSPACE_PROOF_AGENTS_JSON;
assert.ok(endpoint, "OCC_WORKSPACE_PROOF_ENDPOINT is required");
assert.ok(keyPath, "OCC_WORKSPACE_PROOF_KEY_PATH is required");
assert.ok(agentsJson, "OCC_WORKSPACE_PROOF_AGENTS_JSON is required");
assert.ok(typeof process.send === "function", "IPC channel is required");
const agents: unknown = JSON.parse(agentsJson);
assert.ok(isConfigurationDocument(agents));

let nextControlId = 0;
const pendingControls = new Map<
  number,
  {
    readonly resolve: (value: Record<string, unknown>) => void;
    readonly reject: (error: Error) => void;
  }
>();
process.on("message", (message: unknown) => {
  if (!isRecord(message) || typeof message.id !== "number") {
    return;
  }
  const waiter = pendingControls.get(message.id);
  if (waiter === undefined) {
    return;
  }
  pendingControls.delete(message.id);
  if (message.ok === true && isRecord(message.payload)) {
    waiter.resolve(message.payload);
  } else {
    waiter.reject(new Error(`Control action ${message.id} failed`));
  }
});

function control(action: WorkspaceNativeReuseAction): Promise<Record<string, unknown>> {
  const id = ++nextControlId;
  return new Promise((resolve, reject) => {
    pendingControls.set(id, { resolve, reject });
    process.send!({ id, action });
  });
}

async function readStats(): Promise<Record<string, number>> {
  const body = await control("stats");
  const raw = responseRecord(body.stats);
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number") {
      out[key] = value;
    }
  }
  return out;
}

async function writeKeyFile(value: string): Promise<void> {
  await writeFile(keyPath!, value);
}

const compute = {
  ...createDevelopmentComputeDriver(),
  getGatewayEndpoint: () => endpoint,
};
const access = createWorkspaceFilesAccess(compute, keyPath);
const readableResources: Permission["resourceKind"][] = [
  "installation",
  "namespace",
  "configuration",
  "agent",
  "agent_revision",
];
const creatableResources: Permission["resourceKind"][] = ["namespace", "configuration", "agent"];

const fixture = await createTenantReaderFixture({
  installationId: "ins_0366c9eb-b61a-4f6b-8722-a885a9b0d94b",
  label: "native-workspace-reuse",
  administratorName: "Workspace administrator",
  readerName: "Workspace reader",
  administratorPermissions: [
    ...readableResources.map((resourceKind): Permission => ({ action: "read", resourceKind })),
    { action: "administer", resourceKind: "installation" },
    ...creatableResources.map((resourceKind): Permission => ({ action: "create", resourceKind })),
    { action: "deploy", resourceKind: "agent" },
    { action: "operate", resourceKind: "agent" },
  ],
  computeDriver: compute,
  appOptions: () => ({
    workspaceFilesAccess: access,
    publicOrigin: "https://console.oce.localhost",
  }),
});
const call = (path: string, options?: TenantRequestOptions) =>
  tenantRequest(fixture.app, path, options);

assert.equal(
  (await call("/installation/bootstrap", { body: { name: "Native reuse proof" } })).response.status,
  201,
);
const namespace = await call("/namespaces", { body: { name: "Reuse NS" } });
assert.equal(namespace.response.status, 201);
const namespaceId = resourceId(namespace.payload.data);
const controller = fixture.controller;
assert.ok(controller);
await controller.transact((unit) =>
  unit.namespaces.transitionNamespaceStatus(namespaceId, "provisioning", "ready"),
);
const configuration = await call(`/namespaces/${namespaceId}/configurations`, {
  body: { kind: "agent", values: { agents } },
});
assert.equal(configuration.response.status, 201);
const created = await call(`/namespaces/${namespaceId}/agents`, {
  body: {
    name: "Reuse Proof Agent",
    executionMode: "embedded",
    configurationId: resourceId(configuration.payload.data),
    harnessAuth: { method: "runtime" },
  },
});
assert.equal(created.response.status, 201);
const agentId = resourceId(created.payload.data);
const deployed = await call(`/namespaces/${namespaceId}/agents/${agentId}/deploy`, {
  method: "POST",
  body: { development: true },
});
assert.equal(deployed.response.status, 202, JSON.stringify(deployed.payload));
const revisionId = resourceId(deployed.payload.data);
await controller.transact((unit) =>
  unit.agents.compareAndSetActiveRevision(namespaceId, agentId, undefined, revisionId),
);

const path = `/namespaces/${namespaceId}/agents/${agentId}/workspace/files/USER.md`;

// 1. Steady-state reuse across PUT + 8 concurrent GETs through Envoy api_key_auth.
const initialWrite = await call(path, { method: "PUT", body: { content: "reuse-initial-v1\n" } });
assert.equal(initialWrite.response.status, 200, JSON.stringify(initialWrite.payload));
const concurrentReads = await Promise.all(Array.from({ length: 8 }, () => call(path)));
for (const read of concurrentReads) {
  assert.equal(read.response.status, 200);
  assert.equal(responseRecord(read.payload.data).content, "reuse-initial-v1\n");
}
const statsReuse = await readStats();
assert.equal(statValue(statsReuse, "http.workspace.downstream_rq_1xx"), 1);

// 2. In-flight read disconnect on the warm reused tunnel -> single fresh retry returns 200 OK.
await control("arm-drop-read");
const readAfterInflightDrop = await call(path);
assert.equal(
  readAfterInflightDrop.response.status,
  200,
  JSON.stringify(readAfterInflightDrop.payload),
);
assert.equal(responseRecord(readAfterInflightDrop.payload.data).content, "reuse-initial-v1\n");
const statsAfterDrop = await readStats();
assert.equal(statValue(statsAfterDrop, "http.workspace.downstream_rq_1xx"), 2);

// 3. Post-dispatch write disconnect -> 503 UNKNOWN_OUTCOME, zero retry, disk written once.
await control("arm-drop-write");
const droppedWrite = await call(path, {
  method: "PUT",
  body: { content: "committed-before-disconnect-v2\n" },
});
assert.equal(droppedWrite.response.status, 503);
assert.equal(errorCode(droppedWrite.payload), "UNKNOWN_OUTCOME");
const statsAfterWriteDrop = await readStats();
assert.equal(statValue(statsAfterWriteDrop, "http.workspace.downstream_rq_1xx"), 2);
const disk = await control("disk");
assert.equal(disk.content, "committed-before-disconnect-v2\n");

// 4. Key rotation without restart + invalid key rejection through real api_key_auth.
const rewarm = await call(path);
assert.equal(rewarm.response.status, 200);
const statsRewarmed = await readStats();
await writeKeyFile("occ-proof-key-v2");
const rotatedRead = await call(path);
assert.equal(rotatedRead.response.status, 200);
const statsRotated = await readStats();
assert.equal(
  statValue(statsRotated, "http.workspace.downstream_rq_1xx"),
  statValue(statsRewarmed, "http.workspace.downstream_rq_1xx") + 1,
);

const envoy4xxBeforeBad = statValue(statsRotated, "http.workspace.downstream_rq_4xx");
await writeKeyFile("occ-proof-key-invalid");
const invalidKeyRead = await call(path);
assert.equal(invalidKeyRead.response.status, 503);
assert.equal(errorCode(invalidKeyRead.payload), "DEPENDENCY_UNAVAILABLE");
const statsAfterBad = await readStats();
assert.ok(statValue(statsAfterBad, "http.workspace.downstream_rq_4xx") > envoy4xxBeforeBad);

// 5a. Server-side Envoy key removal with unchanged OCC file: natural 15 s idle expiry.
await writeKeyFile("occ-proof-key-v1");
assert.equal((await call(path)).response.status, 200);
await control("revoke-k1-in-envoy");
const warmAfterRevokeIdle = await call(path);
assert.equal(warmAfterRevokeIdle.response.status, 200);
await new Promise((resolve) => setTimeout(resolve, 15_500));
const statsBeforeIdleExpired = await readStats();
const idleExpiredAfterRevoke = await call(path);
assert.equal(idleExpiredAfterRevoke.response.status, 503);
assert.equal(errorCode(idleExpiredAfterRevoke.payload), "DEPENDENCY_UNAVAILABLE");
const statsAfterIdleExpired = await readStats();
assert.ok(
  statValue(statsAfterIdleExpired, "http.workspace.downstream_rq_4xx") >
    statValue(statsBeforeIdleExpired, "http.workspace.downstream_rq_4xx"),
);

// 5b. Server-side Envoy key removal under continuous traffic: natural 30 s admission expiry.
await writeKeyFile("occ-proof-key-v2");
const tunnelCreatedAt = Date.now();
assert.equal((await call(path)).response.status, 200);
await control("revoke-k2-in-envoy");
const warmAfterRevokeActive = await call(path);
assert.equal(warmAfterRevokeActive.response.status, 200);
let activeExpiredStatus = 0;
let activeExpiredCode: string | undefined;
while (Date.now() - tunnelCreatedAt < 35_000) {
  await new Promise((resolve) => setTimeout(resolve, 5_000));
  const response = await call(path);
  activeExpiredStatus = response.response.status;
  activeExpiredCode = errorCode(response.payload);
  if (activeExpiredStatus === 503) {
    break;
  }
  assert.equal(activeExpiredStatus, 200);
}
assert.equal(activeExpiredStatus, 503);
assert.equal(activeExpiredCode, "DEPENDENCY_UNAVAILABLE");
const statsAfterActiveExpired = await readStats();
assert.ok(
  statValue(statsAfterActiveExpired, "http.workspace.downstream_rq_4xx") >
    statValue(statsAfterIdleExpired, "http.workspace.downstream_rq_4xx"),
);

await access.close();
process.disconnect?.();
process.stdout.write(
  JSON.stringify({
    steadyStateUpgrades: statValue(statsReuse, "http.workspace.downstream_rq_1xx"),
    recoveredReadUpgrades: statValue(statsAfterDrop, "http.workspace.downstream_rq_1xx"),
    writeDropStatus: droppedWrite.response.status,
    writeDropCode: errorCode(droppedWrite.payload),
    writeDropUpgrades: statValue(statsAfterWriteDrop, "http.workspace.downstream_rq_1xx"),
    rotatedRead: rotatedRead.response.status,
    invalidKeyRead: invalidKeyRead.response.status,
    warmAfterRevokeIdle: warmAfterRevokeIdle.response.status,
    idleExpiredAfterRevoke: idleExpiredAfterRevoke.response.status,
    warmAfterRevokeActive: warmAfterRevokeActive.response.status,
    activeExpiredAfterRevoke: activeExpiredStatus,
  }) + "\n",
);
