import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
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
import { requiresPostgres } from "../helpers/postgres-database.mjs";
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
  storedProvisioningCounts,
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

      // Apply identifies reviewed state; the caller cannot replace frozen inputs, select
      // another owner, submit file contents, or declare that restore already completed.
      const apply = {
        kind: "gatewayImport",
        requestId: body.requestId,
        previewId: randomUUID(),
        inventoryDigest: "a".repeat(64),
        optionIds: ["omit-1"],
        development: false,
      };
      const path = `/namespaces/${namespace.id}/agents/provision`;
      for (const [key, value] of Object.entries({
        namespaceId: namespace.id,
        actorId: "another-operator",
        name: body.name,
        configuration: body.configuration,
        harnessAuth: body.harnessAuth,
        archive: "opaque-archive",
        path: "workspace/note.md",
        initialWorkspaceFiles: {},
        nativeAdmin: true,
        complete: true,
      })) {
        const refused = await fixture.request("POST", path, { body: { ...apply, [key]: value } });
        assertApiError(refused, 400, "INVALID_REQUEST", key);
        assert.deepEqual(provisioningError(refused).details, [
          { path: `/${key}`, code: "UNKNOWN_FIELD" },
        ]);
      }
      for (const [key, value] of [
        ["development", undefined],
        ["development", "false"],
        ["inventoryDigest", "not-a-digest"],
        ["optionIds", ["omit-1", "omit-1"]],
        ["optionIds", ["workspace/note.md"]],
        ["previewId", ""],
      ] as const) {
        const refused = await fixture.request("POST", path, { body: { ...apply, [key]: value } });
        assertApiError(refused, 400, "INVALID_REQUEST", key);
        assert(
          provisioningError(refused).details?.some(
            ({ path: at }) => at === `/${key}` || at.startsWith(`/${key}/`),
          ),
        );
      }
      assert.deepEqual(await storedProvisioningCounts(fixture.pool, namespace.id), {
        jobs: 0,
        agents: 0,
      });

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

      // The six-field shape reaches regular replay admission. Its body cannot match
      // the ordinary request that owns this key, even though no such preview exists.
      const importReplay = await fixture.request("POST", path, {
        body: { ...apply, optionIds: [] },
      });
      assertApiError(importReplay, 409, "RESOURCE_CONFLICT");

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
      const body = provisioningBody(sourceId);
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
        agents: number;
        configurations: number;
        revisions: number;
        sources: number;
      }>(
        `SELECT
         (SELECT count(*)::integer FROM occ.agents WHERE namespace_id = $1) AS agents,
         (SELECT count(*)::integer FROM occ.configurations WHERE namespace_id = $1) AS configurations,
         (SELECT count(*)::integer FROM occ.agent_revisions WHERE namespace_id = $1) AS revisions,
         (SELECT count(*)::integer FROM occ.credential_sources WHERE namespace_id = $1) AS sources`,
        [namespace.id],
      );
      assert.deepEqual(resources.rows[0], {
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
    },
  );
}
