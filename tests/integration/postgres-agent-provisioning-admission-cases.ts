import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import Type from "typebox";
import { Check } from "typebox/value";
import { WORKSPACE_DEFAULTS_ID, type Installation } from "../../packages/contracts/src/index.ts";
import {
  AgentDeploymentStatusResponse,
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
  AgentRevisionListResponse,
} from "../../packages/contracts/src/api/resources.ts";
import type { ControllerWorkState } from "../../packages/occ/src/index.ts";
import { handedOff, required } from "./postgres-agent-provisioning-setup.ts";

import { provisioningProgress } from "../../packages/occ/src/agent-provisioning.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { createInstallationDriverConfiguration } from "../helpers/installation-driver-configuration.ts";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { createRuntimeComputeDriver } from "./postgres-agent-provisioning-transport-fixture.ts";

import {
  assertProvisionedSourceAccess,
  claimProvisioningWork,
  createFixture,
  createModelSource,
  identifier,
  provisioningBody,
  provisioningError,
  provisioningRow,
  requestAcceptedProvisioning,
  requestId,
} from "./postgres-agent-provisioning-setup.ts";

export function registerAdmissionCases() {
  test(
    "provisioning API queues one job and replays only the exact same request",
    requiresPostgres,
    async (context) => {
      const fixture = await createFixture(context);
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const body = provisioningBody(sourceId);

      const nativeAdminRefused = await fixture.request(
        "POST",
        `/namespaces/${namespace.id}/agents/provision`,
        {
          body: { ...body, nativeAdmin: true },
        },
      );
      assert.equal(
        nativeAdminRefused.status,
        400,
        "disabled installation refuses native admin opt-in",
      );
      const admitted = await fixture.requestChecked(
        AgentProvisioningResponse,
        "POST",
        `/namespaces/${namespace.id}/agents/provision`,
        {
          body,
        },
      );
      assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
      assert.deepEqual(Object.keys(admitted.data).sort(), ["provisioning"]);
      assert.match(admitted.data.provisioning.workId, /^agent-provisioning:/);
      assert.deepEqual(admitted.data.provisioning, {
        requestId: body.requestId,
        workId: admitted.data.provisioning.workId,
        status: "queued",
        phase: "admitted",
        attemptCount: 0,
        updatedAt: admitted.data.provisioning.updatedAt,
        url: `/namespaces/${namespace.id}/agents/provision/${encodeURIComponent(admitted.data.provisioning.workId)}`,
      });
      assert.equal(Number.isNaN(Date.parse(admitted.data.provisioning.updatedAt)), false);
      const status = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "GET",
        `/namespaces/${namespace.id}/agents/provision/${encodeURIComponent(admitted.data.provisioning.workId)}`,
      );
      assert.equal(status.status, 200, JSON.stringify(status.body));
      assert.deepEqual(status.data, admitted.data.provisioning);
      assert.equal(JSON.stringify(admitted.body).includes("model-api-key"), false);
      // The app and fixture have independent delivery queues. Wait for the
      // actual request records, including the replay before counting jobs.
      const expectProvisionRecord = (resourceId: string, id?: string) =>
        waitUntil("provisioning request audit record", async () => {
          const result = await fixture.pool.query(
            `SELECT 1 FROM occ.audit_events WHERE namespace_id = $1
              AND action = 'openclaw.agents.provision'
              AND resource_kind = 'agent' AND resource_id = $2
              AND ($3::text IS NULL OR details->'__occAuditMetadata'->>'requestId' = $3)`,
            [namespace.id, resourceId, id ?? null],
          );
          return result.rows.length > 0;
        });
      await expectProvisionRecord(namespace.id);
      await expectProvisionRecord(admitted.data.provisioning.workId, admitted.body.meta.requestId);
      // The HTTP request is audited too, keyed by the accepted work item.
      const requestAudit = await fixture.pool.query<{ action: string; outcome: string }>(
        `SELECT action, outcome
         FROM occ.audit_events
         WHERE namespace_id = $1 AND resource_kind = 'agent' AND resource_id = $2`,
        [namespace.id, admitted.data.provisioning.workId],
      );
      assert.deepEqual(requestAudit.rows, [
        { action: "openclaw.agents.provision", outcome: "success" },
      ]);

      const row = await provisioningRow(fixture.pool, namespace.id, body.requestId);
      assert.equal(row.work_id, admitted.data.provisioning.workId);
      assert.equal(row.agent_id, null);
      assert.equal(row.configuration_id, null);
      assert.equal(row.status, "queued");
      assert.equal(row.completed_phase, "admitted");
      assert.equal(row.plan.gatewayManagedMode, true);
      assert.equal(JSON.stringify(row).includes("model-api-key"), false);

      const resources = await fixture.pool.query<{
        agents: number;
        configurations: number;
        sources: number;
      }>(
        `SELECT
         (SELECT count(*)::integer FROM occ.agents WHERE namespace_id = $1) AS agents,
         (SELECT count(*)::integer FROM occ.configurations WHERE namespace_id = $1) AS configurations,
         (SELECT count(*)::integer FROM occ.credential_sources WHERE namespace_id = $1) AS sources`,
        [namespace.id],
      );
      assert.deepEqual(resources.rows[0], {
        agents: 0,
        configurations: 0,
        sources: 1,
      });

      const replay = await fixture.requestChecked(
        AgentProvisioningResponse,
        "POST",
        `/namespaces/${namespace.id}/agents/provision`,
        {
          body,
        },
      );
      assert.equal(replay.status, 202, JSON.stringify(replay.body));
      assert.equal(replay.data.provisioning.workId, admitted.data.provisioning.workId);

      // Replaying the caller's provisioning key does not enqueue or audit a second job.
      // The queue record identifies the original HTTP request, not the caller's key.
      await expectProvisionRecord(replay.data.provisioning.workId, replay.body.meta.requestId);
      const queueAudit = await waitFor("original queued job audit record", async () => {
        const current = await fixture.pool.query<{
          resource_kind: string | null;
          resource_id: string | null;
          request_id: string | null;
        }>(
          `SELECT resource_kind, resource_id, details->'__occAuditMetadata'->>'requestId' AS request_id
         FROM occ.audit_events WHERE action = 'openclaw.controller_work.queued'
           AND details->>'workId' = $1`,
          [admitted.data.provisioning.workId],
        );
        return current.rows.length ? current : undefined;
      });
      assert.notEqual(admitted.body.meta.requestId, body.requestId);
      assert.deepEqual(queueAudit.rows, [
        {
          resource_kind: "namespace",
          resource_id: namespace.id,
          request_id: admitted.body.meta.requestId,
        },
      ]);

      assert.equal(replay.data.provisioning.requestId, body.requestId);
      // The same actor may submit the same plan twice. Each job reports the request that admitted it.
      const otherId = requestId();
      const other = await fixture.requestChecked(
        AgentProvisioningResponse,
        "POST",
        `/namespaces/${namespace.id}/agents/provision`,
        {
          body: { ...body, requestId: otherId },
        },
      );
      assert.equal(other.status, 202);
      const otherJob = other.data.provisioning;
      fixture.cancelQueuedWorkAtTeardown(otherJob.workId, "Finished the request identity check.");
      assert.equal(otherJob.requestId, otherId);
      assert.notEqual(otherJob.workId, admitted.data.provisioning.workId);
      const otherStatus = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "GET",
        otherJob.url,
      );
      assert.equal(otherStatus.status, 200);
      assert.deepEqual(otherStatus.data, otherJob);

      const changed = {
        ...body,
        configuration: {
          ...body.configuration,
          values: { ...body.configuration.values, changed: randomUUID() },
        },
      };
      const rejected = await fixture.request(
        "POST",
        `/namespaces/${namespace.id}/agents/provision`,
        {
          body: changed,
        },
      );
      assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
      assert.equal(provisioningError(rejected).code, "RESOURCE_CONFLICT");

      const cleanupClaim = await claimProvisioningWork(
        fixture.pool,
        admitted.data.provisioning.workId,
      );
      const cancelled = await fixture.state.transact((unit) =>
        unit.provisioning.cancel(cleanupClaim, {
          code: "PROVISIONING_CANCELLED",
          message: "admission-only test completed without worker dispatch",
        }),
      );
      assert.equal(cancelled.status, "cancelled");
    },
  );

  test(
    "provisioning status judges claim liveness by the database clock, not the controller clock",
    requiresPostgres,
    async (context) => {
      const fixture = await createFixture(context);
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const admitted = await requestAcceptedProvisioning(fixture, namespace.id, sourceId);
      const { workId } = admitted.data.provisioning;
      const statusPath = `/namespaces/${namespace.id}/agents/provision/${encodeURIComponent(workId)}`;
      const apiStatus = async () => {
        const observed = await fixture.requestChecked(
          AgentProvisioningStatusResponse,
          "GET",
          statusPath,
        );
        assert.equal(observed.status, 200, JSON.stringify(observed.body));
        return observed.data.status;
      };
      // The real State read and status derivation with a controller clock skewed far from
      // PostgreSQL's; the controller route above runs with the real clock (the composed app
      // takes no clock option).
      const statusAt = (instant: string) =>
        fixture.state.read(async (state) => {
          const found = await state.provisioning.findWithWork(workId);
          assert.notEqual(found?.work, undefined, "the provisioning job must join its queue row");
          return provisioningProgress(
            required(found).record,
            required(found).work,
            new Date(instant),
          ).status;
        });
      const setLease = async (interval: string) => {
        const updated = await fixture.pool.query<Record<string, unknown>>(
          `UPDATE occ.controller_work
           SET lease_expires_at = clock_timestamp() + $2::interval
           WHERE idempotency_key = $1 AND state = 'claimed'`,
          [workId, interval],
        );
        assert.equal(updated.rowCount, 1, "test must move the exact claimed lease");
      };

      const claim = await claimProvisioningWork(fixture.pool, workId);
      try {
        assert.equal(await apiStatus(), "running");
        // A controller clock ahead of the lease still reports the live claim.
        assert.equal(await statusAt("2999-01-01T00:00:00Z"), "running");

        // An expired claim is waiting for a new worker, not running.
        await setLease("-1 second");
        assert.equal(await apiStatus(), "queued");
        // A controller clock behind the lease still reports the expired claim as waiting.
        assert.equal(await statusAt("1970-01-01T00:00:00Z"), "queued");
      } finally {
        // Cancel under a live lease so no later worker in this database recovers the job.
        await setLease("10 minutes");
        const cancelled = await fixture.state.transact((unit) =>
          unit.provisioning.cancel(claim, {
            code: "PROVISIONING_CANCELLED",
            message: "lease liveness test completed without worker dispatch",
          }),
        );
        assert.equal(cancelled.status, "cancelled");
      }
    },
  );
}

// The PostgreSQL lane supplies no cluster. Use SSH Compute's load-only startup path
// and the API Deployment fields the production Job generator consumes.
async function workspacePreflight(context: TestContext, installation: Installation) {
  const directory = await temporaryDirectory(context, "occ-workspace-preflight-");
  const config = join(directory, "installation.json");
  const stored = join(directory, "stored.json");
  const rendered = join(directory, "rendered.jsonl");
  const { occ, drivers } = createInstallationDriverConfiguration();
  const compute = {
    id: "compute-ssh",
    configuration: {
      ssh: { identityFile: "/unused/id", knownHostsFile: "/unused/known_hosts" },
      hosts: { stable: { address: "192.0.2.1", user: "root" } },
      runtime: {
        nodePath: "/usr/bin/node",
        openclawPath: "/opt/openclaw/index.js",
        user: "openclaw",
        root: "/var/lib/openclaw",
      },
      network: { gatewayPortRange: { start: 18800, end: 18899 } },
    },
  };
  await writeFile(config, JSON.stringify({ occ, drivers: { ...drivers, compute } }));
  await writeFile(stored, JSON.stringify(installation));
  const api = {
    name: "api",
    image: "controller",
    args: ["apps/controller/src/server.mjs"],
    volumeMounts: [{ name: "installation", mountPath: "/etc/openclaw/installation" }],
  };
  const spec = {
    containers: [api],
    volumes: [{ name: "installation", secret: { secretName: "startup" } }],
  };
  await writeFile(
    rendered,
    JSON.stringify({
      kind: "Deployment",
      metadata: { name: "openclaw-enterprise-api" },
      spec: { template: { spec } },
    }),
  );
  const execute = promisify(execFile);
  const { stdout } = await execute(process.execPath, [
    "scripts/upgrade-startup-preflight.ts",
    "job",
    rendered,
    "api",
    "preflight",
    "system",
    "oce",
    "startup",
    "candidate",
    api.image,
    "120",
    stored,
    "none",
  ]);
  const container = Type.Object({
    args: Type.Array(Type.String()),
    env: Type.Array(Type.Object({ name: Type.String(), value: Type.String() })),
  });
  const pod = Type.Object({ spec: Type.Object({ containers: Type.Tuple([container]) }) });
  const job: unknown = JSON.parse(stdout);
  assert.ok(Check(Type.Object({ spec: Type.Object({ template: pod }) }), job));
  const [command] = job.spec.template.spec.containers;
  // Resolve the image's absolute imports from the checkout. Run the complete
  // generated command with the same limited app connection as the fixture.
  const args = command.args.map((arg) => arg.replaceAll("/app/", "./"));
  const env = {
    ...Object.fromEntries(command.env.map(({ name, value }) => [name, value])),
    OCC_CONFIG_PATH: config,
    OCC_DATABASE_URL: databaseUrl,
    PGOPTIONS: "-c default_transaction_read_only=on",
  };
  return async (expected: "clear" | "mismatch") => {
    const result = await execute(process.execPath, args, { env, timeout: 30000 });
    assert.deepEqual(result.stdout.trim().split("\n"), [
      `workspace-defaults-${expected}`,
      "installation-startup-ready",
    ]);
    assert.doesNotMatch(result.stderr, /private provisioning input/);
  };
}

export function registerHandoffAdmissionCases() {
  for (const authMethod of ["api_key", "codex_pat"] as const) {
    test(
      `${authMethod} provisioning grants existing Source access and hands off one revision`,
      { ...requiresPostgres, timeout: 60_000 },
      async (context) => {
        let deploymentReady = false;
        const computeDriver = createRuntimeComputeDriver();
        const prepareRevision = computeDriver.prepareRevision.bind(computeDriver);
        computeDriver.prepareRevision = async (...args) => ({
          ...(await prepareRevision(...args)),
          ready: deploymentReady,
        });
        const fixture = await createFixture(context, { computeDriver });
        const namespace = await fixture.bootstrapNamespace();
        const sourceId = await createModelSource(fixture, namespace.id, authMethod);
        const body = provisioningBody(sourceId);
        const foreignNamespace = await fixture.bootstrapNamespace();
        const foreignSource = await createModelSource(fixture, foreignNamespace.id);
        const foreign = structuredClone(body);
        foreign.harnessAuth.sourceId = foreignSource;
        const denied = await fixture.request(
          "POST",
          `/namespaces/${namespace.id}/agents/provision`,
          {
            body: foreign,
          },
        );
        assertApiError(denied, 404, "NOT_FOUND");
        const jobs = await fixture.pool.query<Record<string, unknown>>(
          "SELECT work_id FROM occ.agent_provisioning_work WHERE namespace_id = $1",
          [namespace.id],
        );
        assert.equal(jobs.rowCount, 0, "foreign model references must not admit provisioning work");
        const admitted = await fixture.requestChecked(
          AgentProvisioningResponse,
          "POST",
          `/namespaces/${namespace.id}/agents/provision`,
          {
            body,
          },
        );
        assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
        await fixture.startWorker();
        const handoff = await waitFor("initial deployment to remain pending", async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return observed.data.revisionId !== undefined ? handedOff(observed.data) : undefined;
        });
        assert.notEqual(handoff.status, "succeeded");
        deploymentReady = true;
        const status = await waitFor("Agent provisioning to succeed", async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          if (observed.data.revisionId !== undefined) {
            const deployment = await fixture.requestChecked(
              AgentDeploymentStatusResponse,
              "GET",
              `/namespaces/${namespace.id}/agents/${observed.data.agentId}/deployments/${observed.data.revisionId}`,
            );
            assert.notEqual(deployment.data.status, "failed", JSON.stringify(deployment.body));
          }
          return observed.data.status === "succeeded" ? handedOff(observed.data) : undefined;
        });
        assert.equal(status.status, "succeeded");
        assert.equal(status.agentId, handoff.agentId);
        assert.equal(status.revisionId, handoff.revisionId);
        assert.match(status.agentId, identifier("agt"));
        assert.match(status.configurationId, identifier("cfg"));
        fixture.cancelProvisioningAtTeardown(namespace.id, status.agentId);
        await assertProvisionedSourceAccess(fixture, namespace, status, sourceId);
        const revisions = await fixture.state.read((view) =>
          view.revisions.listRevisions(namespace.id, status.agentId),
        );
        assert.equal(revisions.length, 1);
        assert.equal(required(revisions[0]).id, status.revisionId);
        assert.equal(required(revisions[0]).configurationGeneration, 1);
        const savedAuth = required(revisions[0]).harnessAuth;
        assert.equal(savedAuth.method, "credential_source");
        assert.equal(savedAuth.sourceId, body.harnessAuth.sourceId);
        assert.deepEqual(savedAuth.startup, { delivery: "direct", loginMode: authMethod });
        assert.deepEqual(
          computeDriver.calls
            .filter(({ operation }) => operation === "provisionAgentRuntimeCredentials")
            .map(({ agentId }) => agentId),
          [status.agentId],
        );

        const work = await fixture.pool.query<{ state: ControllerWorkState }>(
          "SELECT state FROM occ.controller_work WHERE work_kind = 'provisioning' AND namespace_id = $1 AND idempotency_key = $2",
          [namespace.id, admitted.data.provisioning.workId],
        );
        assert.equal(work.rowCount, 1);
        assert.equal(required(work.rows[0]).state, "succeeded");
      },
    );
  }

  test(
    "a provisioning status past handoff names its deployment's wait only to a reader of that deployment",
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      // Finding 1634: past handoff the job defers without a lease or spent attempts while its
      // first deployment converges, so status and attemptCount alone read like a job never claimed.
      const computeDriver = createRuntimeComputeDriver();
      const prepareRevision = computeDriver.prepareRevision.bind(computeDriver);
      computeDriver.prepareRevision = async (...args) => ({
        ...(await prepareRevision(...args)),
        ready: false,
      });
      const fixture = await createFixture(context, { computeDriver });
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const admitted = await requestAcceptedProvisioning(fixture, namespace.id, sourceId);
      await fixture.startWorker();
      let handoff: ReturnType<typeof handedOff>;
      try {
        // The unready runtime keeps the deployment pending with its own named wait.
        handoff = await waitFor("the first deployment to name its wait", async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return observed.data.revisionId !== undefined &&
            observed.data.progress?.lastAttempt?.code === "REVISION_INCOMPLETE"
            ? handedOff(observed.data)
            : undefined;
        });
      } finally {
        await fixture.stopWorker();
      }
      fixture.cancelProvisioningAtTeardown(namespace.id, handoff.agentId);
      assert.notEqual(handoff.status, "succeeded");
      assert.equal(required(handoff.progress).phase, "deployment");
      assert.equal(
        required(required(handoff.progress).lastAttempt).message,
        "Waiting for the runtime to become ready.",
      );

      // The deployment's wait needs agent_revision read, which the provisioning read does not
      // check. Without it the job still reads, but names only its own deferral.
      await fixture.pool.query<Record<string, unknown>>(
        `INSERT INTO occ.iam_restrictions (id, namespace_id, action, resource_kind, resource_id)
         VALUES ($1, $2, 'read', 'agent_revision', $3)`,
        [`restriction_${randomUUID()}`, namespace.id, handoff.revisionId],
      );
      const deploymentPath = `/namespaces/${namespace.id}/agents/${handoff.agentId}/deployments/${handoff.revisionId}`;
      assert.equal((await fixture.request("GET", deploymentPath)).status, 403);
      const restricted = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "GET",
        admitted.data.provisioning.url,
      );
      assert.equal(restricted.status, 200, JSON.stringify(restricted.body));
      assert.equal(restricted.data.revisionId, handoff.revisionId);
      assert.deepEqual(restricted.data.progress, {
        phase: "deployment",
        lastAttempt: {
          // The job's own deferral is stamped by its last checkpoint.
          at: restricted.data.updatedAt,
          code: "PROVISIONING_DEPLOYMENT_PENDING",
          message: "Waiting for the initial deployment to complete.",
        },
      });

      // Settle the job so no queued work outlives this test in the shared database.
      const stopped = await fixture.request(
        "POST",
        `/namespaces/${namespace.id}/agents/${handoff.agentId}/stop`,
      );
      assert.equal(stopped.status, 202, JSON.stringify(stopped.body));
      await fixture.startWorker();
      try {
        const settled = await waitFor("the stopped provisioning job to settle", async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return ["succeeded", "failed"].includes(observed.data.status)
            ? handedOff(observed.data)
            : undefined;
        });
        assert.equal(settled.error?.code, "REVISION_STOPPED", JSON.stringify(settled));
        assert.equal(Object.hasOwn(settled, "progress"), false);
      } finally {
        await fixture.stopWorker();
      }
    },
  );

  test(
    "initial provisioning settles when a stop interrupts its first deployment",
    { ...requiresPostgres, timeout: 90_000 },
    async (context) => {
      let firstRevisionId: string | undefined;
      const computeDriver = createRuntimeComputeDriver();
      const prepareRevision = computeDriver.prepareRevision.bind(computeDriver);
      // Keep the first revision unready until the owner stops the Agent.
      computeDriver.prepareRevision = async (revision, operationContext) => ({
        ...(await prepareRevision(revision, operationContext)),
        ready: firstRevisionId !== undefined && revision.id !== firstRevisionId,
      });
      const fixture = await createFixture(context, { computeDriver });
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const admitted = await requestAcceptedProvisioning(fixture, namespace.id, sourceId);
      await fixture.startWorker();
      try {
        const handoff = await waitFor("the first deployment to be admitted", async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return observed.data.revisionId !== undefined ? handedOff(observed.data) : undefined;
        });
        firstRevisionId = handoff.revisionId;
        fixture.cancelProvisioningAtTeardown(namespace.id, handoff.agentId);
        const agentPath = `/namespaces/${namespace.id}/agents/${handoff.agentId}`;
        const stopped = await fixture.request("POST", `${agentPath}/stop`);
        assert.equal(stopped.status, 202, JSON.stringify(stopped.body));

        const settled = await waitFor("initial provisioning to settle", async () => {
          const observed = await fixture.requestChecked(
            AgentProvisioningStatusResponse,
            "GET",
            admitted.data.provisioning.url,
          );
          assert.equal(observed.status, 200, JSON.stringify(observed.body));
          return ["succeeded", "failed"].includes(observed.data.status)
            ? handedOff(observed.data)
            : undefined;
        });
        const first = await fixture.requestChecked(
          AgentDeploymentStatusResponse,
          "GET",
          `${agentPath}/deployments/${handoff.revisionId}`,
        );
        assert.equal(first.status, 200, JSON.stringify(first.body));
        assert.equal(first.data.error?.code, "REVISION_STOPPED");
        assert.equal(first.data.status, "failed");
        // The Versions list carries that outcome with the record's code. A Stop ended the version;
        // it did not fail, so the console shows no Failed mark on it after a reload (finding 2422).
        const listed = await fixture.requestChecked(
          AgentRevisionListResponse,
          "GET",
          `${agentPath}/revisions`,
        );
        assert.equal(listed.status, 200, JSON.stringify(listed.body));
        assert.deepEqual(
          listed.data.map(({ id, deploymentStatus, deploymentErrorCode }) => [
            id,
            deploymentStatus,
            deploymentErrorCode,
          ]),
          [[handoff.revisionId, "failed", "REVISION_STOPPED"]],
        );
        assert.equal(settled.status, "failed", JSON.stringify(settled));
        assert.equal(settled.agentId, handoff.agentId);
        assert.equal(settled.revisionId, handoff.revisionId);
        assert.deepEqual(settled.error, {
          code: "REVISION_STOPPED",
          message: "The Agent was stopped before its first deployment finished.",
        });

        // Stop remains a permanent audited failure of the original provisioning request.
        const work = await fixture.pool.query<{
          state: ControllerWorkState;
          reason_code: string | null;
        }>("SELECT state, reason_code FROM occ.controller_work WHERE idempotency_key = $1", [
          admitted.data.provisioning.workId,
        ]);
        assert.deepEqual(work.rows, [
          { state: "failed_permanent", reason_code: "REVISION_STOPPED" },
        ]);
        const audit = await waitFor("stopped provisioning failure record", async () => {
          const result = await fixture.pool.query<{
            kind: string;
            outcome: string;
            code: string | null;
          }>(
            `SELECT kind, outcome, details->>'code' AS code
           FROM occ.audit_events
           WHERE namespace_id = $1
             AND action = 'openclaw.agents.provision.failure'
             AND details->>'workId' = $2`,
            [namespace.id, admitted.data.provisioning.workId],
          );
          return result.rows.length ? result : undefined;
        });
        assert.deepEqual(audit.rows, [
          { kind: "mutation", outcome: "failure", code: "REVISION_STOPPED" },
        ]);
        const retried = await fixture.request("POST", `${admitted.data.provisioning.url}/retry`);
        assert.equal(retried.status, 409, JSON.stringify(retried.body));
        const revisions = await fixture.state.read((view) =>
          view.revisions.listRevisions(namespace.id, handoff.agentId),
        );
        assert.deepEqual(
          revisions.map(({ id }) => id),
          [handoff.revisionId],
        );
      } finally {
        await fixture.stopWorker();
      }
    },
  );

  test(
    "queued provisioning keeps the Harness key and creates no Agent or Configuration before a worker runs",
    { ...requiresPostgres, timeout: 60_000 },
    async (context) => {
      const fixture = await createFixture(context);
      const namespace = await fixture.bootstrapNamespace();
      const sourceId = await createModelSource(fixture, namespace.id);
      const body = {
        ...provisioningBody(sourceId),
        initialWorkspaceFiles: { "USER.md": "private provisioning input" },
        workspaceDefaultsId: WORKSPACE_DEFAULTS_ID,
      };
      const admitted = await fixture.requestChecked(
        AgentProvisioningResponse,
        "POST",
        `/namespaces/${namespace.id}/agents/provision`,
        {
          body,
        },
      );
      assert.equal(admitted.status, 202, JSON.stringify(admitted.body));
      fixture.cancelQueuedWorkAtTeardown(
        admitted.data.provisioning.workId,
        "The admission check ends before a Worker claims this request.",
      );
      const resources = await fixture.pool.query<{
        role: string;
        setups: number;
        agents: number;
        configurations: number;
        revisions: number;
        sources: number;
      }>(
        `SELECT current_user AS role,
         (SELECT count(*)::integer FROM occ.workspace_setups WHERE namespace_id = $1) AS setups,
         (SELECT count(*)::integer FROM occ.agents WHERE namespace_id = $1) AS agents,
         (SELECT count(*)::integer FROM occ.configurations WHERE namespace_id = $1) AS configurations,
         (SELECT count(*)::integer FROM occ.agent_revisions WHERE namespace_id = $1) AS revisions,
         (SELECT count(*)::integer FROM occ.credential_sources WHERE namespace_id = $1) AS sources`,
        [namespace.id],
      );
      assert.deepEqual(resources.rows[0], {
        role: "occ_app",
        setups: 0,
        agents: 0,
        configurations: 0,
        revisions: 0,
        sources: 1,
      });
      const status = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        "GET",
        admitted.data.provisioning.url,
      );
      assert.equal(status.status, 200, JSON.stringify(status.body));
      assert.equal(status.data.status, "queued");
      assert.equal(status.data.agentId, undefined);
      assert.equal(status.data.configurationId, undefined);
      const work = await fixture.pool.query<{ state: ControllerWorkState }>(
        "SELECT state FROM occ.controller_work WHERE work_kind = 'provisioning' AND namespace_id = $1 AND idempotency_key = $2",
        [namespace.id, admitted.data.provisioning.workId],
      );
      assert.deepEqual(work.rows, [{ state: "queued" }]);

      const accepted = required(
        await fixture.state.read((view) =>
          view.provisioning.findByWorkId(admitted.data.provisioning.workId),
        ),
      );
      assert.equal(accepted.completedPhase, "admitted");
      assert.deepEqual(accepted.plan.initialWorkspaceFiles, body.initialWorkspaceFiles);
      assert.equal(accepted.plan.workspaceDefaultsId, WORKSPACE_DEFAULTS_ID);
      const check = await workspacePreflight(
        context,
        required(await fixture.state.loadInstallation()),
      );
      await check("clear");

      // Today's API refuses stale pins. Persist a second immutable queued plan
      // as admitted by 2026.11.10, before any Agent or setup exists for it.
      const { record } = await fixture.state.transact((unit) =>
        unit.provisioning.create({
          namespaceId: namespace.id,
          actorId: accepted.actorId,
          workId: `agent-provisioning:${randomUUID().replaceAll("-", "")}`,
          requestId: requestId(),
          requestFingerprint: "0".repeat(64),
          plan: {
            ...accepted.plan,
            name: "Earlier workspace defaults",
            workspaceDefaultsId: "bd94dcafd93db4500bf1c427c5a91131cb27a6947e3a33af3daa86df97f38da9",
          },
        }),
      );
      fixture.cancelQueuedWorkAtTeardown(record.workId, "Finished the preflight check.");
      assert.equal(record.agentId, undefined);
      assert.equal(record.completedPhase, "admitted");
      assert.equal(record.status, "queued");
      await check("mismatch");
    },
  );
}
