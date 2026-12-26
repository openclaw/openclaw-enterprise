import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { TestContext } from "node:test";
import pg from "pg";
import type { InstallationRuntimeDrivers } from "../../apps/controller/src/composition/installation-config.ts";
import { KubernetesComputeDriver } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { createControllerWorker, type ControllerWorker } from "../../apps/controller/src/worker.ts";
import type {
  AgentRevision,
  ComputeDriver,
  SecretDriver,
} from "../../packages/contracts/src/index.ts";
import { PostgresWorkQueue, repositoryRetirementWorkKey } from "../../packages/occ/src/index.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl } from "../helpers/postgres-database.mjs";
import { listen } from "../helpers/listen.ts";
import { callbackGate, waitFor } from "../helpers/wait-for.ts";

type PostgresAgentFixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;
type App = PostgresAgentFixture["app"];

// Pause only the runtime status read. Let the caller order its concurrent change against
// the answer, then stop the serial Worker before recovery or removal can mask the first result.
export async function assertCredentialFailureRetirement(
  t: TestContext,
  options: {
    pool: pg.Pool;
    compute: KubernetesComputeDriver;
    key: string;
    revisionId: string;
    makeWorker: (emit: (event: Readonly<Record<string, unknown>>) => void) => ControllerWorker;
    duringRead: (reportFailure: () => void) => Promise<void>;
  },
) {
  const { pool, compute, key, revisionId, makeWorker, duringRead } = options;
  const queue = new PostgresWorkQueue(pool);
  const retirement = repositoryRetirementWorkKey(revisionId);
  const code = "CREDENTIAL_SOURCE_VERSION_CHANGED";
  const reading = callbackGate<string>("retained credential status read");
  const answer = Promise.withResolvers<void>();
  const observed = t.mock.method(
    compute,
    "observeCredentialDeployment",
    async (revision: Readonly<AgentRevision>) => {
      reading.resolve(revision.id);
      await answer.promise;
      return { state: "failed" as const, code };
    },
  );
  const prepare = t.mock.method(compute, "prepareRevision");
  const first = callbackGate<{ drained: Promise<void> }>("first maintenance transaction");
  const worker = makeWorker((event) => {
    if (
      event.event === "worker.error" ||
      (event.event === "worker.completed" && event.workId === key)
    ) {
      const drained = worker.stopLoop();
      void drained.catch(() => {});
      first.resolve({ drained });
    }
  });
  try {
    await worker.start();
    assert.equal(await reading.reached(), revisionId);
    const claim = await queue.findWork(key);
    assert.equal(claim?.state, "claimed");
    assert.equal(claim.revisionId, revisionId);
    assert.ok(claim.auditAttemptId);
    assert.equal(await queue.findWork(retirement), undefined);
    await duringRead(() => answer.resolve());
    const { drained } = await first.reached();
    await drained;
    const failed = await queue.findWork(key);
    assert.equal(failed?.state, "failed_permanent", "the original credential failure must commit");
    assert.equal(failed.auditAttemptId, claim.auditAttemptId);
    assert.equal(failed.reasonCode, code);
    assert.equal(observed.mock.callCount(), 1);
    assert.equal(
      prepare.mock.calls.some(({ arguments: [read] }) => read.id === revisionId),
      false,
    );
    assert.equal(
      (await queue.findWork(retirement))?.state,
      "queued",
      "credential failure must commit terminal retirement even with finite removal",
    );
    // No subsequent claim has touched either version. Equal inserting transaction IDs
    // distinguish atomic registration from two successful, separately committed writes.
    const sameCommit = await pool.query(
      `SELECT 1 FROM occ.controller_work failure JOIN occ.controller_work cleanup
         ON failure.xmin = cleanup.xmin
       WHERE failure.idempotency_key=$1 AND cleanup.idempotency_key=$2`,
      [key, retirement],
    );
    assert.equal(sameCommit.rowCount, 1, "failure and retirement must share a transaction");
  } finally {
    answer.resolve();
    await worker.stop();
    prepare.mock.restore();
    observed.mock.restore();
  }
}

export const observeGateway = async (context: TestContext, driver: ComputeDriver) => {
  const arrivals: string[] = [];
  const port = await listen(
    context,
    createServer((incoming, reply) => {
      arrivals.push(`${incoming.method} ${incoming.url}`);
      incoming.resume();
      reply.writeHead(200, { "content-type": "application/json" });
      reply.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }));
    }),
  );
  // Keep the real Compute admission, model, and revision route. Only a
  // genuinely available endpoint can reach the loopback Gateway fixture.
  assert.ok(driver instanceof KubernetesComputeDriver);
  const resolve = driver.getChatCompletionsEndpoint.bind(driver);
  const endpoint = context.mock.method(
    driver,
    "getChatCompletionsEndpoint",
    (active: AgentRevision) => {
      const selected = resolve(active);
      if (selected.status !== "available") {
        return selected;
      }
      const url = new URL(selected.url);
      url.protocol = "http:";
      url.host = `127.0.0.1:${port}`;
      return { ...selected, url: url.href };
    },
  );
  return { arrivals, restore: () => endpoint.mock.restore() };
};
export function stagedCredentialRequests({
  namespaceId,
  inject,
  app,
  remember,
  material,
  defaults,
}: {
  namespaceId: string;
  inject: PostgresAgentFixture["inject"];
  app: App;
  remember: <T extends { body: string }>(response: T) => T;
  material: string[];
  defaults: () => { configurationId: string; sourceId: string };
}) {
  const base = `/namespaces/${namespaceId}`;
  const request = async (
    method: string,
    path: string,
    body: object | undefined,
    status: number,
    selectedApp = app,
  ) => {
    const response = remember(await inject(method, path, body, selectedApp));
    assert.equal(response.statusCode, status, response.body);
    return status === 204 ? undefined : response.json().data;
  };
  const expectChat = async (target: App, active: AgentRevision, arrivals: string[]) => {
    const response = await inject(
      "POST",
      `/agents/${active.agentId}/chat`,
      { messages: [{ role: "user", content: "Hello" }] },
      target,
    );
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().choices[0].message.content, "ok");
    assert.deepEqual(arrivals, [
      `POST /http-chat/namespaces/${namespaceId}/agents/${active.agentId}/revisions/${active.id}/v1/chat/completions`,
    ]);
  };
  const createStaticSource = async (
    name: string,
    options: { config?: object; connectionTemplateId?: string; secret?: string } = {},
    selectedApp = app,
  ) => {
    const secret = options.secret ?? randomUUID();
    material.push(secret);
    return request(
      "POST",
      `${base}/credential-sources`,
      { name, type: "static", ...options, secret },
      201,
      selectedApp,
    );
  };
  const createDedicatedAgent = (
    name: string,
    options: {
      configurationId?: string;
      sourceId?: string;
      plugins?: object;
    } = {},
    selectedApp = app,
  ) => {
    const selectedSourceId = options.sourceId ?? defaults().sourceId;
    return request(
      "POST",
      `${base}/agents`,
      {
        name,
        configurationId: options.configurationId ?? defaults().configurationId,
        executionMode: "dedicated",
        harnessAuth: { method: "credential_source", sourceId: selectedSourceId },
        credentialSources: [{ sourceId: selectedSourceId }],
        ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
      },
      201,
      selectedApp,
    );
  };
  return { request, expectChat, createStaticSource, createDedicatedAgent };
}

export function stagedCredentialWork({
  namespaceId,
  pool,
  state,
  secretDriver,
  tokenServiceId,
}: Pick<PostgresAgentFixture, "pool" | "state"> & {
  namespaceId: string;
  secretDriver: SecretDriver;
  tokenServiceId: string;
}) {
  const deferReconcileWork = async (candidate: { agentId: string; id: string }) => {
    const deferred = await pool.query(
      "UPDATE occ.controller_work SET available_at=clock_timestamp() + interval '1 hour' WHERE namespace_id=$1 AND agent_id=$2 AND revision_id=$3 AND idempotency_key=$4 AND state='queued'",
      [namespaceId, candidate.agentId, candidate.id, `agent_revision:${candidate.id}:reconcile`],
    );
    assert.equal(deferred.rowCount, 1);
  };
  const activateRevisionDirectly = async (candidate: { agentId: string; id: string }) => {
    const active = await state.transact((unit) =>
      unit.agents.compareAndSetActiveRevision(
        namespaceId,
        candidate.agentId,
        undefined,
        candidate.id,
      ),
    );
    assert.equal(active?.activeRevisionId, candidate.id);
  };
  const withCustody = (drivers: InstallationRuntimeDrivers) => ({
    ...drivers,
    installation: {
      ...drivers.installation,
      drivers: {
        ...drivers.installation.drivers,
        secret: { ...drivers.installation.drivers.secret!, id: secretDriver.id },
        token_service: { ...drivers.installation.drivers.token_service!, id: tokenServiceId },
      },
    },
    secretDriver,
  });
  const runWorker = async <T>(
    mode: "development" | "production",
    drivers: InstallationRuntimeDrivers,
    run: () => Promise<T>,
    maxAttempts = 1,
    emit: (event: Readonly<Record<string, unknown>>) => void = () => {},
    workerPool = new pg.Pool({ connectionString: databaseUrl }),
    convergenceTimeoutMs?: number,
  ): Promise<T> => {
    const worker = createControllerWorker({
      pool: workerPool,
      drivers,
      mode,
      controlPlaneAuditEnabled: true,
      pollIntervalMs: 15,
      maxAttempts,
      ...(convergenceTimeoutMs !== undefined && { convergenceTimeoutMs }),
      emit,
    });
    try {
      await worker.start();
      return await run();
    } finally {
      await worker.stop();
    }
  };
  const withSelectedWorker = <T>(
    drivers: InstallationRuntimeDrivers,
    run: () => Promise<T>,
    maxAttempts = 1,
  ) => runWorker("production", drivers, run, maxAttempts);
  const withWorker = <T>(
    drivers: InstallationRuntimeDrivers,
    run: () => Promise<T>,
    maxAttempts = 1,
    emit?: (event: Readonly<Record<string, unknown>>) => void,
    workerPool?: pg.Pool,
    convergenceTimeoutMs?: number,
  ) =>
    runWorker(
      "development",
      withCustody(drivers),
      run,
      maxAttempts,
      emit,
      workerPool,
      convergenceTimeoutMs,
    );
  type StopWork = { id: string; state: string; reason_code: string | null };
  const waitForStopWork = (agentId: string, label = "the Agent Stop work to complete") =>
    waitFor(label, async () => {
      const { rows } = await pool.query<StopWork>(
        "SELECT idempotency_key AS id, state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND agent_target='stopped' ORDER BY created_at DESC LIMIT 1",
        [namespaceId, agentId],
      );
      return ["succeeded", "failed_permanent"].includes(rows[0]?.state ?? "") ? rows[0] : undefined;
    });
  const waitForReconcileWork = (agentId: string, revisionId: string, label: string) =>
    waitFor(label, async () => {
      const { rows } = await pool.query<{ state: string; reason_code: string | null }>(
        "SELECT state, reason_code FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2 AND idempotency_key=$3",
        [namespaceId, agentId, `agent_revision:${revisionId}:reconcile`],
      );
      return rows[0]?.state === "succeeded" ? rows[0] : undefined;
    });

  return {
    deferReconcileWork,
    activateRevisionDirectly,
    withCustody,
    withWorker,
    withSelectedWorker,
    waitForStopWork,
    waitForReconcileWork,
  };
}

export async function assertNoStagedCredentialMaterial({
  pool,
  namespaceIds,
  publicResponses,
  material,
  logs,
}: {
  pool: PostgresAgentFixture["pool"];
  namespaceIds: readonly string[];
  publicResponses: readonly string[];
  material: readonly string[];
  logs: readonly unknown[];
}) {
  const currentMetadata = await pool.query<{ metadata: string }>(
    "SELECT to_jsonb(s)::text AS metadata FROM occ.credential_sources AS s WHERE s.namespace_id = ANY($1::text[])",
    [namespaceIds],
  );
  assert.ok(currentMetadata.rows.length > 0);
  for (const value of material) {
    assert.equal(
      publicResponses.some((body) => body.includes(value)),
      false,
    );
    assert.equal(
      currentMetadata.rows.some((row) => row.metadata.includes(value)),
      false,
    );
    assert.equal(JSON.stringify(logs).includes(value), false);
    const leaked = await pool.query(
      "SELECT count(*)::int AS count FROM occ.audit_events AS a WHERE namespace_id = ANY($1::text[]) AND to_jsonb(a)::text LIKE $2",
      [namespaceIds, `%${value}%`],
    );
    assert.equal(leaked.rows[0].count, 0);
  }
}
