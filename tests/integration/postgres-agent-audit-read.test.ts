import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import {
  fetchArchiveStatus,
  startArchiveService,
} from "../../apps/controller/src/audit-archive/service.ts";
import pg from "pg";
import { Check } from "typebox/value";
import {
  createArchiveWriter,
  loadArchivePointer,
  archivePointerCurrent,
  PostgresAuditArchiveWorker,
  DependencyUnavailableError,
  type ArchiveProgress,
} from "../../packages/occ/src/index.ts";

import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { RequestId, RevisionId, type AgentAuditPage } from "../../packages/contracts/src/index.ts";
import { publishedAuditArchiveDisk } from "../fixtures/audit-archive-disk.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { cookieHeaderFromSetCookie } from "../helpers/auth-session.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, disposableMigrationUrl, withPool } from "../helpers/postgres-database.mjs";
import { createRuntimeLogComputeDriver } from "../helpers/runtime-logs.ts";
import { readAllAuditEvents } from "../helpers/runtime-audit-harness.ts";
import { waitFor, waitUntil } from "../helpers/wait-for.ts";
import { disclosureChecks } from "./postgres-agent-audit-disclosure-case.ts";
import { checkClassifierReads } from "./postgres-agent-audit-content-case.ts";
import { checkProtectedReads } from "./postgres-protected-audit-read-case.ts";
import { checkMixedAuditHistory } from "./postgres-audit-mixed-history-case.ts";
import { checkAuditCapturePolicy } from "./postgres-audit-policy-case.ts";
import { checkArchiveProgress } from "./postgres-audit-archive-progress-case.ts";
import { checkProtectedHttpChat } from "./postgres-protected-http-chat-case.ts";
import { checkDeletedAgentAudit } from "./postgres-deleted-agent-audit-case.ts";
import { checkPurgeFairness } from "./postgres-audit-purge-fairness-case.ts";
import { checkRuntimeProtectedContent } from "./postgres-runtime-protected-content-case.ts";
import { checkGatewayAudit } from "./postgres-agent-audit-gateway-case.ts";
import { openShellAuditHeaders } from "./postgres-agent-audit-sandbox-case.ts";

const authSecret = "agent-audit-reader-postgres-auth-secret";
const migrationUrl = process.env.OCC_TEST_AGENT_AUDIT_READ_MIGRATION_DATABASE_URL;
const disclosureAction = "openclaw.audit.agent.read";

async function grantAuditRead(
  { inject, principal }: Awaited<ReturnType<typeof createPostgresAgentApp>>,
  iamPath: string,
  agentId: string,
) {
  const role = await inject("POST", `${iamPath}/roles`, {
    permissions: [{ action: "read_audit", resourceKind: "agent" }],
  });
  assert.equal(role.statusCode, 201, role.body);
  const binding = {
    subjectKind: "identity",
    subjectId: principal.id,
    roleId: role.json().data.id,
    resourceKind: "agent",
    resourceId: agentId,
  };
  const grant = await inject("POST", `${iamPath}/access-bindings`, binding);
  assert.equal(grant.statusCode, 201, grant.body);
  return { binding, grant };
}

test(
  "Agent audit reads require exact grants and honor the Installation disclosure policy",
  {
    skip: migrationUrl ? false : "Prepare the dedicated postgres-platform file fixture.",
    timeout: 90_000,
  },
  async (t) => {
    // This test rejects audit writes and interrupts COMMIT on its own disposable database.
    const verifiedMigrationUrl = disposableMigrationUrl(
      migrationUrl,
      /^\/openclaw_ci_postgres_agent_audit_read_[a-f0-9]{12}$/,
      "Both roles must use the same disposable Agent audit read database.",
    );
    assert.ok(databaseUrl);
    const proxy = await commitAckProxy(databaseUrl, {
      transactionStatement: "SELECT occ.hold_agent_audit_policy($1)",
    });
    const auditPool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const auditGatewayKey = randomUUID();
    // The API log is where OCC reports OpenShell decisions it could not record.
    const logLines: string[] = [];
    const logger = createOccLogger({
      component: "occ-api",
      destination: {
        write(chunk: string) {
          logLines.push(chunk);
          return true;
        },
      },
    });
    const archiveDirectory = await mkdtemp(join(tmpdir(), "oce-agent-archive-"));
    let measuredArchiveProgress: ArchiveProgress | null = null;
    const archiveWriter = await startArchiveService({
      role: "writer",
      progress: () => measuredArchiveProgress,
      directory: archiveDirectory,
      locationId: "primary",
      host: "127.0.0.1",
      port: 0,
    });
    const serverPort = (server: Server) => {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      return address.port;
    };
    const archiveReader = await startArchiveService({
      role: "reader",
      directory: archiveDirectory,
      locationId: "primary",
      host: "127.0.0.1",
      port: 0,
      writerStatusUrl: `http://127.0.0.1:${serverPort(archiveWriter)}/internal/audit-archive/status`,
    });
    let archiveUrl = `http://127.0.0.1:${serverPort(archiveReader)}/internal/audit-archive/status`;
    t.after(async () => {
      for (const server of [archiveReader, archiveWriter]) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
      }
      await rm(archiveDirectory, { recursive: true, force: true });
      await rm(`${archiveDirectory}-detached`, { recursive: true, force: true });
    });
    let holdArchiveStatus: (() => Promise<void>) | undefined;
    const fixture = await createPostgresAgentApp(t, {
      label: "agent-audit",
      authSecret,
      requestAudit: true,
      openShellAuditHeaders,
      transportDatabaseUrl: proxy.url,
      controllerOptions: { recordOperations: true },
      stateOptions: { workQueue: { controlPlaneAuditEnabled: true }, auditPool },
      appOptions: {
        agentAuditCursorSecret: authSecret,
        auditArchiveStatus: async () => {
          await holdArchiveStatus?.();
          return fetchArchiveStatus(archiveUrl, "primary");
        },
        nativeAdmin: { enabled: false, domain: "agent.oce.localhost" },
        nativeAdminGatewayApiKey: async () => auditGatewayKey,
        logger,
      },
    });
    const { pool, state, principal, app, adminAccount, inject, deployAgent } = fixture;
    t.after(async () => {
      await state.auditDelivery.close();
      await auditPool.end();
    });
    t.after(() => proxy.close());
    const { agent, namespace, revision, createRequestId } = await deployAgent("Agent Audit Reader");
    const archiveStatus = await inject("GET", "/installation/audit-storage-status");
    assert.equal(archiveStatus.statusCode, 200, archiveStatus.body);
    assert.equal(archiveStatus.json().data.archive.state, "available");
    assert.equal(archiveStatus.json().data.archive.capacityScope, "filesystem");
    assert.ok(archiveStatus.json().data.archive.usedBytes >= 0);
    assert.equal(archiveStatus.json().data.archive.estimatedDaysLeft, null);
    assert.equal(archiveStatus.json().data.archive.progress, null);
    assert.ok(!archiveStatus.body.includes(archiveDirectory));
    const baseline = archiveStatus.json().data;
    t.diagnostic(
      `Storage baseline: database=${baseline.databaseBytes} audit_relations=${baseline.metadata.totalRelationBytes} metadata_limit=${baseline.metadata.maxBytes} filesystem_used=${baseline.archive.usedBytes} filesystem_available=${baseline.archive.availableBytes}; installation throughput and remaining days unknown.`,
    );
    // During a rolling upgrade the archive service can still return the preceding wire shape.
    const currentUrl = archiveUrl;
    const legacy = createServer((_request, reply) =>
      reply.end(
        JSON.stringify({
          state: "full",
          locationId: "primary",
          availableBytes: 0,
          totalBytes: 65536,
        }),
      ),
    );
    await new Promise<void>((resolve) => legacy.listen(0, "127.0.0.1", resolve));
    try {
      archiveUrl = `http://127.0.0.1:${serverPort(legacy)}/internal/audit-archive/status`;
      const full = await inject("GET", "/installation/audit-storage-status");
      assert.equal(full.statusCode, 200, full.body);
      assert.equal(full.json().data.archive.state, "full");
      assert.equal(full.json().data.archive.availableBytes, 0);
      assert.equal(full.json().data.archive.totalBytes, 65536);
      assert.equal(full.json().data.archive.usedBytes, null);
      assert.equal(full.json().data.archive.progress, null);
    } finally {
      archiveUrl = currentUrl;
      await new Promise<void>((resolve, reject) =>
        legacy.close((error) => (error ? reject(error) : resolve())),
      );
    }
    // Installation authority can change while the API waits on the archive service.
    let entered!: () => void;
    let release!: () => void;
    const enteredStatus = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releaseStatus = new Promise<void>((resolve) => {
      release = resolve;
    });
    holdArchiveStatus = () => {
      entered();
      return releaseStatus;
    };
    const pendingStatus = inject("GET", "/installation/audit-storage-status");
    await enteredStatus;
    const deny = `rst_${randomUUID()}`;
    try {
      await pool.query(
        "INSERT INTO occ.iam_restrictions(id,action,resource_kind,resource_id,effect) VALUES($1,'administer','installation',$2,'deny')",
        [deny, fixture.controller.installation.id],
      );
      release();
      assert.equal((await pendingStatus).statusCode, 403);
    } finally {
      release();
      holdArchiveStatus = undefined;
      await withPool(verifiedMigrationUrl, (migrator: pg.Pool) =>
        migrator.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [deny]),
      );
    }
    assert.ok(archiveStatus.json().data.metadata.totalRelationBytes > 0);
    // Detaching the archive changes its status, while the ordinary Agent deployment still succeeds.
    await rename(archiveDirectory, `${archiveDirectory}-detached`);
    const unavailable = await inject("GET", "/installation/audit-storage-status");
    assert.equal(unavailable.json().data.archive.state, "missing");
    assert.equal(unavailable.json().data.archive.usedBytes, null);
    const other = await deployAgent("Other Agent");
    await rename(`${archiveDirectory}-detached`, archiveDirectory);
    const agentPath = `/namespaces/${namespace.id}/agents/${agent.id}`;
    const otherPath = `/namespaces/${other.namespace.id}/agents/${other.agent.id}`;
    const auditPath = `${agentPath}/audit-events`;
    const otherAuditPath = `${otherPath}/audit-events`;
    const iamPath = `/namespaces/${namespace.id}/iam`;

    const unsigned = await app.inject({ method: "GET", url: auditPath });
    assert.equal(unsigned.statusCode, 401, unsigned.body);
    const denied = await inject("GET", auditPath);
    assert.equal(denied.statusCode, 403, denied.body);
    const readOne = await inject("GET", agentPath);
    assert.equal(readOne.statusCode, 200, readOne.body);
    const readOther = await inject("GET", otherPath);
    assert.equal(readOther.statusCode, 200, readOther.body);
    const readTwo = await inject("GET", agentPath);
    assert.equal(readTwo.statusCode, 200, readTwo.body);

    const { binding, grant } = await grantAuditRead(fixture, iamPath, agent.id);
    assert.equal((await inject("GET", otherAuditPath)).statusCode, 403);

    await waitUntil(
      "the Agent read observations to reach the healthy writer",
      async () =>
        (
          await pool.query(
            `SELECT 1 FROM occ.audit_events WHERE action='openclaw.api.request.result' AND details->'__occAuditMetadata'->>'requestId'=$1`,
            [readTwo.json().meta.requestId],
          )
        ).rowCount === 1,
    );

    const first = await inject("GET", `${auditPath}?limit=1`);
    assert.equal(first.statusCode, 200, first.body);
    assert.equal(first.headers["cache-control"], "no-store");
    const firstPage: AgentAuditPage = first.json().data;
    assert.equal(firstPage.events.length, 1);
    const firstEvent = firstPage.events[0];
    assert.equal(firstEvent?.event, "api_request");
    assert.equal(firstEvent.operationId, "getAgent");
    assert.equal(firstPage.events[0]?.requestId, readTwo.json().meta.requestId);
    assert.equal(firstPage.events[0]?.actorId, principal.id);
    assert.ok(firstPage.nextCursor);
    assert.ok(!first.body.includes(revision.id));

    const disclosure = async (requestId: string) =>
      (
        await pool.query(
          `SELECT namespace_id, resource_id, details FROM occ.audit_events
         WHERE kind = 'access' AND action = $1 AND details->'__occAuditMetadata'->>'requestId' = $2`,
          [disclosureAction, requestId],
        )
      ).rows;
    await waitUntil(
      "the disclosure observation to reach the healthy writer",
      async () => (await disclosure(first.json().meta.requestId)).length === 1,
    );
    const stored = await disclosure(first.json().meta.requestId);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].resource_id, agent.id);
    assert.equal(stored[0].namespace_id, namespace.id);
    assert.equal(stored[0].details.returnedCount, 1);
    assert.equal(stored[0].details.windowStart, firstPage.window.start);
    assert.equal(stored[0].details.windowEnd, firstPage.window.end);
    assert.deepEqual(await disclosure(denied.json().meta.requestId), []);

    const second = await inject("GET", `${auditPath}?cursor=${firstPage.nextCursor}`);
    assert.equal(second.statusCode, 200, second.body);
    const secondPage: AgentAuditPage = second.json().data;
    assert.deepEqual(secondPage.window, firstPage.window);
    assert.equal(secondPage.events[0]?.requestId, readOne.json().meta.requestId);
    assert.equal(
      (await inject("GET", `${otherAuditPath}?cursor=${firstPage.nextCursor}`)).statusCode,
      400,
    );
    const corruptCursor =
      (firstPage.nextCursor[0] === "A" ? "B" : "A") + firstPage.nextCursor.slice(1);
    assert.equal((await inject("GET", `${auditPath}?cursor=${corruptCursor}`)).statusCode, 400);

    // A fresh session for the same human cannot reuse the previous session's cursor.
    const secondSession = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { host: "127.0.0.1" },
      payload: adminAccount,
    });
    assert.equal(secondSession.statusCode, 200, secondSession.body);
    const cookies = secondSession.headers["set-cookie"];
    assert.ok(cookies);
    const otherSession = await app.inject({
      method: "GET",
      url: `${auditPath}?cursor=${firstPage.nextCursor}`,
      headers: {
        host: "127.0.0.1",
        cookie: cookieHeaderFromSetCookie(Array.isArray(cookies) ? cookies : [cookies]),
      },
    });
    assert.equal(otherSession.statusCode, 400, otherSession.body);

    const checkDisclosure = disclosureChecks(fixture, verifiedMigrationUrl, authSecret);
    const { expectDenied: expectDeniedPage } = await checkDisclosure(t, {
      namespaceId: namespace.id,
      agentId: agent.id,
      path: auditPath + "?end=2001-01-01T00:00:00.000Z",
      action: disclosureAction,
      permission: "read_audit",
      details: { returnedCount: 0 },
      data: { events: [] },
    });

    // Revocation takes effect on every page, even when the client already holds a cursor.
    const revoked = await inject("DELETE", `${iamPath}/access-bindings/${grant.json().data.id}`);
    assert.equal(revoked.statusCode, 204, revoked.body);
    await expectDeniedPage();
    const oldPage = await inject("GET", `${auditPath}?cursor=${firstPage.nextCursor}`);
    assert.equal(oldPage.statusCode, 403, oldPage.body);
    assert.deepEqual(await disclosure(oldPage.json().meta.requestId), []);

    const grantedAgain = await inject("POST", `${iamPath}/access-bindings`, binding);
    assert.equal(grantedAgain.statusCode, 201, grantedAgain.body);
    await withPool(verifiedMigrationUrl, async (migrator: pg.Pool) => {
      await migrator.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_agent_disclosure
        CHECK (action <> 'openclaw.audit.agent.read') NOT VALID`);
      try {
        const lossesBefore = state.auditDelivery.health().lostEvents;
        const permitted = await inject("GET", auditPath);
        assert.equal(permitted.statusCode, 200, permitted.body);
        assert.equal((await inject("GET", otherAuditPath)).statusCode, 403);
        await waitUntil(
          "the refused disclosure to exhaust background retries",
          () => state.auditDelivery.health().lostEvents > lossesBefore,
        );
        assert.deepEqual(await disclosure(permitted.json().meta.requestId), []);
        const health = await inject("GET", "/installation/audit-delivery-health");
        assert.equal(health.statusCode, 200, health.body);
        assert.equal(health.json().data.writer.state, "gap");
        assert.ok(health.json().data.writer.lostEvents > lossesBefore);
        assert.ok(health.json().data.writer.lastFailureAt);
        assert.ok(health.json().data.writer.deliveredEvents > 0);
        assert.ok(health.json().data.writer.eventsPerSecond > 0);
        assert.match(health.json().data.writer.lastFailureReasonCode, /^AUDIT_/);
        assert.equal((await inject("GET", "/installation/audit-storage-status")).statusCode, 200);
      } finally {
        await migrator.query(
          "ALTER TABLE occ.audit_events DROP CONSTRAINT reject_agent_disclosure",
        );
      }
    });

    // A failure of the authorization/resource transaction itself is distinct from a failed
    // audit writer. Do not disclose after losing the transaction acknowledgement.
    proxy.arm();
    const unknown = await inject("GET", auditPath);
    assert.equal(unknown.statusCode, 503, unknown.body);
    assert.equal(unknown.json().data, undefined);
    assert.ok(proxy.observedCommit);
    const unknownRequestId = unknown.json().meta.requestId as string;
    assert.equal((await disclosure(unknownRequestId)).length, 0);
    await waitUntil(
      "the failed read result to reach the healthy writer",
      async () =>
        (
          await pool.query(
            `SELECT 1 FROM occ.audit_events WHERE action='openclaw.api.request.result' AND details->'__occAuditMetadata'->>'requestId'=$1`,
            [unknownRequestId],
          )
        ).rowCount === 1,
    );
    const unknownResult = await pool.query(
      `SELECT outcome, details->'statusCode' AS "statusCode",
              details->'__occAuditMetadata'->>'reasonCode' AS "reasonCode"
       FROM occ.audit_events WHERE action = 'openclaw.api.request.result'
         AND details->'__occAuditMetadata'->>'requestId' = $1`,
      [unknownRequestId],
    );
    assert.deepEqual(unknownResult.rows, [
      { outcome: "failure", statusCode: 503, reasonCode: "COMMIT_OUTCOME_UNKNOWN" },
    ]);

    // Admit through HTTP, then run a Worker with a different Compute identity. Both
    // operations must record terminal failures without exposing the internal reason.
    const deploy = await inject("POST", `${agentPath}/deploy`, { development: true });
    assert.equal(deploy.statusCode, 202, deploy.body);
    const deploymentId = deploy.json().data.id as string;
    assert.notEqual(deploymentId, revision.id);

    // A reader's exact Agent grant excludes a peer in the same Namespace,
    // including the peer's revision records.
    const configuration = await inject("POST", `/namespaces/${namespace.id}/configurations`, {
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-4.1"),
    });
    assert.equal(configuration.statusCode, 201, configuration.body);
    const peer = await inject("POST", `/namespaces/${namespace.id}/agents`, {
      name: "Audit peer",
      configurationId: configuration.json().data.id,
      executionMode: "dedicated",
      harnessAuth: { method: "runtime" },
    });
    assert.equal(peer.statusCode, 201, peer.body);
    const peerAgent = peer.json().data;
    const peerPath = `/namespaces/${namespace.id}/agents/${peerAgent.id}`;
    const peerDeployment = await inject("POST", `${peerPath}/deploy`, { development: true });
    assert.equal(peerDeployment.statusCode, 202, peerDeployment.body);
    assert.equal((await inject("GET", `${peerPath}/audit-events`)).statusCode, 403);

    const workKey = `agent_revision:${deploymentId}:reconcile`;
    const peerWorkKey = `agent_revision:${peerDeployment.json().data.id}:reconcile`;
    const worker = createControllerWorker({
      pool: new pg.Pool({ connectionString: databaseUrl }),
      pollIntervalMs: 20,
      mode: "development",
      controlPlaneAuditEnabled: true,
      computeDriver: createRuntimeLogComputeDriver({ id: "other-compute" }),
      emit() {},
    });
    await worker.start();
    try {
      // Both revisions share a Namespace. A worker can hold its row until commit,
      // and an audit read must refuse to wait for a concurrent writer.
      await waitUntil("both deployed revisions to finish", async () => {
        const result = await pool.query(
          "SELECT state FROM occ.controller_work WHERE idempotency_key = ANY($1::text[])",
          [[workKey, peerWorkKey]],
        );
        return (
          result.rowCount === 2 && result.rows.every((row) => row.state === "failed_permanent")
        );
      });
    } finally {
      await worker.stop();
    }

    const response = await inject("GET", auditPath);
    assert.equal(response.statusCode, 200, response.body);
    const page: AgentAuditPage = response.json().data;
    const lifecycle = page.events.filter((entry) => entry.event === "agent_lifecycle");
    const created = lifecycle.find((entry) => entry.requestId === createRequestId);
    assert.equal(created?.action, "openclaw.agents.create");
    assert.equal(created.actorId, principal.id);
    assert.equal(created.agentRevisionId, undefined);
    const admitted = lifecycle.find(
      (entry) =>
        entry.action === "openclaw.agents.deploy" && entry.agentRevisionId === deploymentId,
    );
    assert.equal(admitted?.outcome, "success");
    assert.equal(admitted.actorId, principal.id);
    assert.equal(admitted.requestId, deploy.json().meta.requestId);
    const peerRequestIds = [peer.json().meta.requestId, peerDeployment.json().meta.requestId];
    assert.ok(page.events.every((entry) => !peerRequestIds.includes(entry.requestId)));
    const queued = page.events.find(
      (entry) => entry.event === "work_queued" && entry.requestId === deploy.json().meta.requestId,
    );
    assert.ok(queued?.event === "work_queued" && queued.workId);
    const claimed = page.events.find(
      (entry) => entry.event === "work_claimed" && entry.workId === queued.workId,
    );
    const completed = page.events.find(
      (entry) => entry.event === "work_result" && entry.workId === queued.workId,
    );
    assert.ok(claimed?.event === "work_claimed");
    assert.ok(completed?.event === "work_result");
    assert.equal(claimed?.workState, "claimed");
    assert.equal(claimed?.attemptId, claimed?.id);
    assert.equal(completed?.workState, "failed_permanent");
    assert.equal(completed?.outcome, "failure");
    assert.equal(completed?.attemptId, claimed?.attemptId);
    assert.ok(!JSON.stringify([queued, claimed, completed]).includes(deploymentId));
    assert.ok(!response.body.includes(workKey));
    assert.ok(!response.body.includes("COMPUTE_DRIVER_MISMATCH"));
    assert.ok(!response.body.includes(readOther.json().meta.requestId));

    let recovered: Awaited<ReturnType<typeof checkGatewayAudit>> | undefined;
    await t.test("the Gateway can write only for its registered Agent revision", async (child) => {
      const peerGrant = await inject("POST", `${iamPath}/access-bindings`, {
        ...binding,
        resourceId: peerAgent.id,
      });
      assert.equal(peerGrant.statusCode, 201, peerGrant.body);
      recovered = await checkGatewayAudit(child, {
        app,
        pool,
        state,
        migrationUrl: verifiedMigrationUrl,
        startCappedApp: async (maxBytes) => {
          const capped = await createPostgresAgentApp(child, {
            label: "agent-audit-headroom",
            authSecret,
            requestAudit: true,
            openShellAuditHeaders,
            appOptions: { logger },
            poolOptions: { options: `-c occ.control_plane_audit_max_bytes=${maxBytes}` },
          });
          return { app: capped.app, state: capped.state, pool: capped.pool };
        },
        revision,
        other: other.revision,
        codex: peerDeployment.json().data,
        replacementId: deploymentId,
        actorId: principal.id,
        readPage: async (agentId, cursor, projectionVersion) => {
          const query = new URLSearchParams(cursor ? { cursor } : { limit: "100" });
          if (projectionVersion) {
            query.set("projectionVersion", String(projectionVersion));
          }
          const response = await inject(
            "GET",
            `/namespaces/${namespace.id}/agents/${agentId}/audit-events?${query}`,
          );
          assert.equal(response.statusCode, 200, response.body);
          return response.json().data;
        },
        warnings: () =>
          logLines
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .filter((entry) => entry.severity === "WARN"),
      });
    });

    await t.test("an analyst can page through a recovered past period", async (child) => {
      assert.ok(recovered);
      const evidence = recovered;
      const end = encodeURIComponent(evidence.end);
      const current = await inject("GET", auditPath);
      assert.equal(current.statusCode, 200, current.body);
      assert.ok(
        current
          .json()
          .data.events.every(
            (event: { id: string }) =>
              event.id !== evidence.sessionEventId && event.id !== evidence.turnEventId,
          ),
      );

      // These records arrived through signed replay after their producer was revoked.
      // The first-page end selects the original event time, not the delivery time.
      const first = await inject("GET", `${auditPath}?end=${end}&limit=1`);
      assert.equal(first.statusCode, 200, first.body);
      const page: AgentAuditPage = first.json().data;
      assert.deepEqual(page.window, {
        start: new Date(Date.parse(evidence.end) - 24 * 60 * 60 * 1000).toISOString(),
        end: evidence.end,
      });
      assert.deepEqual(
        page.events.map((event) => event.id),
        [evidence.sessionEventId],
      );
      assert.equal(Date.parse(page.events[0]!.occurredAt), Date.parse(page.window.end));
      assert.ok(page.nextCursor);
      await waitUntil(
        "the past-period disclosure to reach the healthy writer",
        async () => (await disclosure(first.json().meta.requestId)).length === 1,
      );
      const recorded = await disclosure(first.json().meta.requestId);
      assert.equal(recorded.length, 1);
      assert.equal(recorded[0].details.windowStart, page.window.start);
      assert.equal(recorded[0].details.windowEnd, page.window.end);
      assert.equal(recorded[0].details.returnedCount, 1);

      // A cursor for a past period is valid for 15 minutes after the server issues it.
      const second = await inject("GET", `${auditPath}?cursor=${page.nextCursor}`);
      assert.equal(second.statusCode, 200, second.body);
      const next: AgentAuditPage = second.json().data;
      assert.deepEqual(next.window, page.window);
      assert.deepEqual(
        next.events.map((event) => event.id),
        [evidence.turnEventId],
      );
      assert.equal(Date.parse(next.events[0]!.occurredAt), Date.parse(page.window.start));
      assert.equal(next.nextCursor, null);
      assert.equal(
        (await inject("GET", `${auditPath}?cursor=${page.nextCursor}&end=${end}`)).statusCode,
        400,
      );
      assert.equal(
        (await inject("GET", `${auditPath}?cursor=${page.nextCursor}&limit=2`)).statusCode,
        400,
      );
      assert.equal((await inject("GET", `${otherAuditPath}?end=${end}`)).statusCode, 403);
      const future = encodeURIComponent(new Date(Date.now() + 60_000).toISOString());
      assert.equal((await inject("GET", `${auditPath}?end=${future}`)).statusCode, 400);
      assert.equal(
        (await inject("GET", `${auditPath}?end=2026-01-01T00:00:00%2B00:00`)).statusCode,
        400,
      );
      assert.equal(
        (await inject("GET", `${auditPath}?end=0000-01-01T00:00:00.000Z`)).statusCode,
        400,
      );
      // Pre-epoch window ends cannot form a valid 24-hour range in PostgreSQL; the API must
      // reject them as 400 INVALID_REQUEST rather than surfacing a 503 storage error.
      const preEpochEnd = await inject("GET", `${auditPath}?end=0001-01-01T00:00:00.000Z`);
      assert.equal(preEpochEnd.statusCode, 400, preEpochEnd.body);
      assert.equal(preEpochEnd.json().error.code, "INVALID_REQUEST");
      // Advance only the application clock. A valid old-period cursor expires
      // 15 minutes after issue, even though its selected period ended yesterday.
      const now = Date.now();
      child.mock.timers.enable({ apis: ["Date"], now });
      try {
        child.mock.timers.setTime(now + 15 * 60 * 1000 + 1);
        assert.equal(
          (await inject("GET", `${auditPath}?cursor=${page.nextCursor}`)).statusCode,
          400,
        );
      } finally {
        child.mock.timers.reset();
      }
    });

    await t.test(
      "an analyst needs both direct grants for turn messages and tool details",
      async (child) => {
        assert.ok(recovered);
        const evidence = recovered;
        // The tool and turn can fall on different pages as producers report more events.
        const events = await readAllAuditEvents(async (cursor) => {
          const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "?limit=100";
          const page = await inject("GET", auditPath + query);
          assert.equal(page.statusCode, 200, page.body);
          return page.json().data as AgentAuditPage;
        });
        const turn = events.find((event) => event.id === evidence.linkedTurnEventId);
        assert.ok(
          turn?.event === "runtime_activity" && turn.action === "openclaw.runtime.turn.started",
        );
        assert.equal(turn.details.messageLink, "linked");
        const tool = events.find((event) => event.id === evidence.toolLinkEventId);
        assert.ok(
          tool?.event === "runtime_activity" &&
            tool.action === "openclaw.runtime.tool_content.linked",
        );
        const toolPath = `${auditPath}/${tool.id}/message`;
        const readTool = () => inject("GET", toolPath);
        const path = `${auditPath}/${turn.id}/message`;
        const read = () => inject("GET", path);
        assert.equal((await app.inject({ method: "GET", url: path })).statusCode, 401);
        assert.equal((await read()).statusCode, 403);
        assert.equal((await app.inject({ method: "GET", url: toolPath })).statusCode, 401);
        assert.equal((await readTool()).statusCode, 403);
        const permission = { action: "read_audit_content", resourceKind: "agent" };
        const contentRole = await inject("POST", `${iamPath}/roles`, { permissions: [permission] });
        assert.equal(contentRole.statusCode, 201, contentRole.body);
        const subject = {
          subjectKind: "identity",
          subjectId: principal.id,
          roleId: contentRole.json().data.id,
        };
        const bind = async (resourceId: string) => {
          const response = await inject("POST", `${iamPath}/access-bindings`, {
            ...subject,
            resourceKind: "agent",
            resourceId,
          });
          assert.equal(response.statusCode, 201, response.body);
          return response.json().data.id as string;
        };
        // A peer grant gives no access to this chat, even when the caller knows the event ID.
        const peerGrant = await bind(peerAgent.id);
        assert.equal((await read()).statusCode, 403);
        assert.equal((await readTool()).statusCode, 403);
        const peerToolRead = await inject("GET", `${peerPath}/audit-events/${tool.id}/message`);
        assert.equal(peerToolRead.statusCode, 404, peerToolRead.body);
        const peerRead = await inject("GET", `${peerPath}/audit-events/${turn.id}/message`);
        assert.equal(peerRead.statusCode, 404, peerRead.body);

        // Both exact grants allow the lookup. The old revision is not serving this Agent.
        await bind(agent.id);
        const missing = await read();
        assert.equal(missing.statusCode, 404, missing.body);
        assert.equal(missing.json().data, undefined);
        assert.equal(missing.json().error.reason, "revision_unavailable");
        const oldTool = await readTool();
        assert.equal(oldTool.statusCode, 404, oldTool.body);
        assert.equal(oldTool.json().error.reason, "revision_unavailable");
        assert.equal(oldTool.json().data, undefined);
        assert.equal((await inject("GET", `${toolPath}?toolCallId=other`)).statusCode, 400);
        const unknown = await inject("GET", `${auditPath}/${evidence.unlinkedTurnEventId}/message`);
        assert.equal(unknown.statusCode, 404, unknown.body);
        assert.equal(unknown.json().error.reason, undefined);
        assert.equal((await inject("GET", `${path}?messageId=other`)).statusCode, 400);
        // The peer has both grants. A current revision can open only an approved
        // reason for an independently recorded automatic decision.
        await checkClassifierReads(
          child,
          fixture,
          peerPath,
          auditGatewayKey,
          checkDisclosure,
          async () =>
            (await inject("DELETE", `${iamPath}/access-bindings/${peerGrant}`)).statusCode,
        );
        await bind(peerAgent.id);
        const removed = await inject(
          "DELETE",
          `${iamPath}/access-bindings/${grantedAgain.json().data.id}`,
        );
        assert.equal(removed.statusCode, 204, removed.body);
        assert.equal((await read()).statusCode, 403);
        assert.equal((await readTool()).statusCode, 403);
      },
    );
    await t.test(
      "capture policy stays off until explicitly bounded and respects current authority",
      async () => checkAuditCapturePolicy(fixture, other, authSecret, verifiedMigrationUrl),
    );
    await t.test(
      "runtime tool hooks deliver protected same-event content without blocking execution",
      async (child) => checkRuntimeProtectedContent(child, fixture, verifiedMigrationUrl),
    );
    await t.test(
      "protected content uses exact current grants and survives an audit outage",
      async (child) =>
        checkProtectedReads(
          child,
          fixture,
          other,
          authSecret,
          verifiedMigrationUrl,
          checkDisclosure,
        ),
    );
    await t.test(
      "legacy and v2 policy and tool evidence coexist without breaking v5 pages",
      async () => checkMixedAuditHistory(fixture, other, authSecret),
    );
    await t.test(
      "protected HTTP relay observations preserve v5 and never gate chat",
      async (child) => checkProtectedHttpChat(child, fixture, other, verifiedMigrationUrl),
    );
    await t.test(
      "deleted Agent audit retains scope and denies without restoring operational grants",
      async () => {
        await checkDeletedAgentAudit(fixture, verifiedMigrationUrl, databaseUrl!);
        await checkPurgeFairness(fixture, verifiedMigrationUrl);
      },
    );
    await t.test(
      "the archive worker publishes verified Parquet after a lost commit reply and fences lifecycle cleanup",
      async () => {
        // The worker uses the application role and actual committed observations from this Agent workflow.
        const fault = await commitAckProxy(databaseUrl!);
        const archivePool = new pg.Pool({
          connectionString: fault.url,
          max: 1,
          options: "-c occ.control_plane_audit_max_bytes=1",
        });
        const writer = createArchiveWriter({ primary: archiveDirectory });
        const worker = new PostgresAuditArchiveWorker({
          pool: archivePool,
          writer,
          locationId: "primary",
          minimumAgeSeconds: 604800,
          pressurePercent: 85,
          report: (progress) => {
            measuredArchiveProgress = progress;
          },
        });
        try {
          const lease = await pool.connect();
          try {
            await lease.query(
              "SELECT pg_advisory_lock(hashtextextended('occ.audit-archive-writer',0))",
            );
            await worker.runOnce();
            assert.equal(
              await loadArchivePointer(lease, fixture.controller.installation.id),
              undefined,
            );
          } finally {
            await lease.query(
              "SELECT pg_advisory_unlock(hashtextextended('occ.audit-archive-writer',0))",
            );
            lease.release();
          }
          fault.arm();
          await worker.runOnce();
          const { pointer: published, catalog: disk } = await publishedAuditArchiveDisk(
            pool,
            fixture.controller.installation.id,
            "primary",
            archiveDirectory,
          );
          const first = await pool.query<{
            id: string;
            namespace_id: string | null;
            agent_id: string | null;
          }>(
            `SELECT e.id,e.namespace_id,occ.audit_agent_owner(e.namespace_id,e.resource_kind,e.resource_id,e.details) AS agent_id FROM occ.audit_events e ORDER BY e.occurred_at,e.id LIMIT 1`,
          );
          const source = first.rows[0]!;
          const scope = {
            installationId: published.installationId,
            namespaceId: source.namespace_id,
            agentId: source.agent_id,
          };
          const entry = await disk.find(scope, source.id);
          assert.ok(entry);
          assert.equal((await disk.read(entry)).id, source.id);
          assert.equal(await disk.find({ ...scope, agentId: randomUUID() }, source.id), undefined);
          assert.equal(
            (
              await disk.list(
                scope,
                "0001-01-01T00:00:00.000000Z",
                "9999-12-31T23:59:59.999999Z",
                100,
              )
            ).filter((e) => e.id === source.id).length,
            1,
          );
          assert.equal(await archivePointerCurrent(pool, published), true);
          // A committed item remains in SQL; damage to the selected disk index fails closed.
          const indexPath = join(archiveDirectory, entry.index.key);
          await rename(indexPath, `${indexPath}.detached`);
          await assert.rejects(disk.read(entry), DependencyUnavailableError);
          await rename(`${indexPath}.detached`, indexPath);
          assert.equal(
            (
              await pool.query("SELECT count(*)::int AS n FROM occ.audit_events WHERE id=$1", [
                source.id,
              ])
            ).rows[0].n,
            1,
          );
          await worker.runOnce();
          const { catalog: currentDisk } = await publishedAuditArchiveDisk(
            pool,
            published.installationId,
            "primary",
            archiveDirectory,
          );
          assert.ok(await currentDisk.find(scope, source.id));
          const status = await inject("GET", "/installation/audit-storage-status");
          assert.equal(status.statusCode, 200, status.body);
          assert.equal(status.json().data.archive.progress.scope, "archive_worker_process");
          // A late committed event sorts behind the scan position. Age scheduling must revisit it without pressure.
          await pool.query("DELETE FROM occ.audit_metadata_retention_policy");
          const lateId = `aud_${randomUUID()}`;
          const lateWorkId = randomUUID();
          await pool.query(
            `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) SELECT $1,occurred_at-interval '8 days',kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,coalesce(details,'{}'::jsonb)||jsonb_build_object('workId',$3::text) FROM occ.audit_events WHERE id=$2`,
            [lateId, source.id, lateWorkId],
          );
          let partialWritten = false;
          const partialWriter = {
            ...writer,
            async writeImmutable(id: string, key: string, bytes: Uint8Array) {
              if (!partialWritten) {
                partialWritten = true;
                await writer.writeImmutable(id, key, Buffer.from("partial"));
                throw Object.assign(new Error("Interrupted unpublished write."), { code: "EIO" });
              }
              await writer.writeImmutable(id, key, bytes);
            },
          };
          const faultyWorker = new PostgresAuditArchiveWorker({
            pool,
            writer: partialWriter,
            locationId: "primary",
            minimumAgeSeconds: 604800,
            pressurePercent: 85,
          });
          for (let i = 0; i < 3 && !partialWritten; i++) {
            await faultyWorker.runOnce();
          }
          assert.ok(partialWritten);
          assert.ok(
            (await pool.query("SELECT job_id FROM occ.audit_archive_state")).rows[0].job_id,
          );
          await faultyWorker.runOnce();
          assert.equal(faultyWorker.progress().reasonCode, "AUDIT_ARCHIVE_STAGING_CORRUPT");
          assert.equal(
            (await pool.query("SELECT job_id FROM occ.audit_archive_state")).rows[0].job_id,
            null,
          );
          const ageWorker = new PostgresAuditArchiveWorker({
            pool,
            writer,
            locationId: "primary",
            minimumAgeSeconds: 604800,
            pressurePercent: 85,
          });
          await ageWorker.runOnce();
          await ageWorker.runOnce();
          const { pointer: latePointer, catalog: lateDisk } = await publishedAuditArchiveDisk(
            pool,
            published.installationId,
            "primary",
            archiveDirectory,
          );
          assert.ok(await lateDisk.find(scope, lateId));
          assert.deepEqual(
            (await lateDisk.correlate(scope, "workId", lateWorkId, 100)).map((e) => e.id),
            [lateId],
          );
          // Expiry invalidates the published generation before deleting the SQL source.
          await pool.query(
            "INSERT INTO occ.audit_metadata_retention_policy(installation_id,version,retention_days,updated_by) VALUES($1,$2,1,$3)",
            [published.installationId, randomUUID(), principal.id],
          );
          // An expired event retained for live protected content must not cancel eligible neighbors.
          const retainedExpired = `aud_${randomUUID()}`;
          const neighbor = `aud_${randomUUID()}`;
          await pool.query(
            "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome) VALUES($1,clock_timestamp()-interval '3 days','runtime_activity','fixture','agent.message.received',$2,'agent',$3,'success')",
            [retainedExpired, namespace.id, agent.id],
          );
          await pool.query(
            "INSERT INTO occ.audit_content_descriptors(event_id,ordinal,namespace_id,agent_id,kind,original_status,policy_version,ref,expires_at) VALUES($1,0,$2,$3,'message_input','captured',$4,$5,clock_timestamp()+interval '1 hour')",
            [retainedExpired, namespace.id, agent.id, randomUUID(), randomUUID()],
          );
          await pool.query(
            `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) SELECT $1,clock_timestamp()-interval '12 hours',kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details FROM occ.audit_events WHERE id=$2`,
            [neighbor, source.id],
          );
          for (let i = 0; i < 5; i++) {
            await worker.runOnce();
            const f = await publishedAuditArchiveDisk(
              pool,
              published.installationId,
              "primary",
              archiveDirectory,
            );
            if (await f.catalog.find(scope, neighbor)) {
              break;
            }
          }
          const mixed = await publishedAuditArchiveDisk(
            pool,
            published.installationId,
            "primary",
            archiveDirectory,
          );
          assert.ok(await mixed.catalog.find(scope, neighbor));
          assert.equal(
            await mixed.catalog.find(
              {
                installationId: published.installationId,
                namespaceId: namespace.id,
                agentId: agent.id,
              },
              retainedExpired,
            ),
            undefined,
          );
          assert.equal(
            (
              await pool.query("SELECT count(*)::int AS n FROM occ.audit_events WHERE id=$1", [
                retainedExpired,
              ])
            ).rows[0].n,
            1,
          );
          await pool.query("DELETE FROM occ.audit_metadata_retention_policy");
          // A fixed sweep watermark guarantees a backdated commit is revisited even while forward pages remain full.
          for (let i = 0; i < 5; i++) {
            const st = (await pool.query("SELECT sweep_at FROM occ.audit_archive_state")).rows[0];
            if (!st.sweep_at) {
              break;
            }
            await worker.runOnce();
          }
          const seedPage = async (n: number, age: string) =>
            pool.query(
              `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) SELECT 'aud_'||gen_random_uuid(),clock_timestamp()-$3::interval,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,'{}'::jsonb FROM occ.audit_events CROSS JOIN generate_series(1,$1::int) WHERE id=$2`,
              [n, source.id, age],
            );
          await seedPage(256, "12 hours");
          await worker.runOnce();
          const backdated = `aud_${randomUUID()}`;
          await pool.query(
            `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) SELECT $1,clock_timestamp()-interval '13 hours',kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,'{}'::jsonb FROM occ.audit_events WHERE id=$2`,
            [backdated, source.id],
          );
          let revisited = false;
          // A partially archived page can require a separate verified no-op pass.
          for (let i = 0; i < 10 && !revisited; i++) {
            await seedPage(128, "0 seconds");
            const forward = (
              await pool.query(
                "SELECT count(*)::int AS n FROM occ.audit_events e CROSS JOIN occ.audit_archive_state s WHERE s.scan_at IS NOT NULL AND (e.occurred_at,e.id)>(s.scan_at,s.scan_id)",
              )
            ).rows[0].n;
            if (i === 0) {
              assert.ok(forward >= 128);
            }
            await worker.runOnce();
            const f = await publishedAuditArchiveDisk(
              pool,
              published.installationId,
              "primary",
              archiveDirectory,
            );
            revisited = !!(await f.catalog.find(scope, backdated));
          }
          assert.equal(revisited, true);
          await pool.query(
            "INSERT INTO occ.audit_metadata_retention_policy(installation_id,version,retention_days,updated_by) VALUES($1,$2,1,$3)",
            [published.installationId, randomUUID(), principal.id],
          );
          await pool.query("SELECT occ.expire_audit_metadata(100)");
          assert.equal(
            (
              await pool.query("SELECT count(*)::int AS n FROM occ.audit_events WHERE id=$1", [
                lateId,
              ])
            ).rows[0].n,
            0,
          );
          assert.equal(await archivePointerCurrent(pool, latePointer), false);
          assert.equal(
            (await pool.query("SELECT occ.purge_agent_audit_batch(100) AS n")).rows[0].n,
            -1,
          );
          // Neither a detached volume nor an empty replacement at the same path proves cleanup.
          await rename(archiveDirectory, `${archiveDirectory}-detached`);
          await worker.runOnce();
          assert.ok(
            (await pool.query("SELECT cleanup_epoch FROM occ.audit_archive_state")).rows[0]
              .cleanup_epoch,
          );
          await mkdir(archiveDirectory);
          await worker.runOnce();
          assert.ok(
            (await pool.query("SELECT cleanup_epoch FROM occ.audit_archive_state")).rows[0]
              .cleanup_epoch,
          );
          assert.equal(
            (await pool.query("SELECT occ.purge_agent_audit_batch(100) AS n")).rows[0].n,
            -1,
          );
          await rm(archiveDirectory, { recursive: true, force: true });
          await rename(`${archiveDirectory}-detached`, archiveDirectory);
          for (let i = 0; i < 20; i++) {
            await worker.runOnce();
            const row = await pool.query("SELECT cleanup_epoch FROM occ.audit_archive_state");
            if (!row.rows[0].cleanup_epoch) {
              break;
            }
          }
          assert.equal(
            (await pool.query("SELECT cleanup_epoch FROM occ.audit_archive_state")).rows[0]
              .cleanup_epoch,
            null,
          );
          await pool.query(
            "UPDATE occ.audit_archive_state SET scan_at=NULL,scan_id=NULL,sweep_at=NULL,sweep_id=NULL",
          );
          // The row is not due at the initial observation, then crosses its deadline before expiry.
          const crossing = `aud_${randomUUID()}`;
          await pool.query(
            `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) SELECT $1,clock_timestamp()-interval '1 day'+interval '3 seconds',kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details FROM occ.audit_events WHERE id=$2`,
            [crossing, source.id],
          );
          await worker.runOnce();
          const crossingFixture = await publishedAuditArchiveDisk(
            pool,
            published.installationId,
            "primary",
            archiveDirectory,
          );
          assert.ok(await crossingFixture.catalog.find(scope, crossing));
          const expiryClient = await pool.connect();
          try {
            await expiryClient.query("BEGIN");
            await expiryClient.query("SELECT 1 FROM occ.audit_archive_state FOR UPDATE");
            assert.equal(
              (
                await expiryClient.query(
                  "SELECT occurred_at<clock_timestamp()-interval '1 day' AS due FROM occ.audit_events WHERE id=$1",
                  [crossing],
                )
              ).rows[0].due,
              false,
            );
            await expiryClient.query("SELECT pg_sleep(3.2)");
            assert.ok(
              (await expiryClient.query("SELECT occ.expire_audit_metadata(100) AS n")).rows[0].n >
                0,
            );
            await expiryClient.query("COMMIT");
          } catch (error) {
            await expiryClient.query("ROLLBACK");
            throw error;
          } finally {
            expiryClient.release();
          }
          assert.equal(await archivePointerCurrent(pool, crossingFixture.pointer), false);
          await checkArchiveProgress({
            pool,
            pressurePool: archivePool,
            writer,
            directory: archiveDirectory,
            scope,
            sourceId: source.id,
          });
          const missing = new PostgresAuditArchiveWorker({
            pool: archivePool,
            writer: createArchiveWriter({ primary: join(archiveDirectory, "missing") }),
            locationId: "primary",
            minimumAgeSeconds: 604800,
            pressurePercent: 85,
          });
          await missing.runOnce();
          assert.equal(missing.progress().reasonCode, "AUDIT_ARCHIVE_UNAVAILABLE");
          assert.equal((await inject("GET", agentPath)).statusCode, 200);
        } finally {
          await worker.stop();
          await archivePool.end();
          await fault.close();
        }
      },
    );
  },
);

test(
  "A deploy request identifies its admitted revision after a lost COMMIT reply",
  {
    skip: migrationUrl ? false : "Prepare the dedicated postgres-platform file fixture.",
    timeout: 45_000,
  },
  async (t) => {
    disposableMigrationUrl(migrationUrl, /^\/openclaw_ci_postgres_agent_audit_read_[a-f0-9]{12}$/);
    assert.ok(databaseUrl);
    // The POST also commits request audit records. Drop only the reply
    // to the transaction that inserts the admitted revision.
    const proxy = await commitAckProxy(databaseUrl, {
      transactionStatement: `INSERT INTO occ.agent_revisions
           (id, namespace_id, agent_id, revision_number, backend_id, admitted_spec, gateway_managed_mode, admitted_at, first_deployment_digest,
            network_proxy_url, network_proxy_credential_source_id, network_proxy_admission, network_proxy_token_service_instance_id, development)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, clock_timestamp(), $8, $9, $10, $11, $12, $13)
           RETURNING admitted_at`,
    });
    const fixture = await createPostgresAgentApp(t, {
      label: "agent-audit",
      authSecret,
      requestAudit: true,
      transportDatabaseUrl: proxy.url,
      controllerOptions: { recordOperations: true },
      stateOptions: { workQueue: { controlPlaneAuditEnabled: true } },
      appOptions: { agentAuditCursorSecret: authSecret },
    }).finally(() => t.after(() => proxy.close()));
    const { inject, principal } = fixture;
    const { namespace, agent, revision } = await fixture.deployAgent("Unconfirmed deployment");
    const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
    await grantAuditRead(fixture, `/namespaces/${namespace.id}/iam`, agent.id);

    proxy.arm();
    const uncertain = await inject("POST", `${path}/deploy`, { development: true });
    assert.ok(
      proxy.observedCommit,
      `No revision COMMIT observed (deploy returned HTTP ${uncertain.statusCode})`,
    );
    assert.equal(uncertain.statusCode, 503);
    const failure = uncertain.json();
    assert.equal(failure.error.code, "DEPENDENCY_UNAVAILABLE");
    assert.match(failure.error.message, /outcome is unknown/);
    const requestId = failure.meta.requestId;
    assert.ok(Check(RequestId, requestId));
    assert.equal(uncertain.headers["x-request-id"], requestId);

    // Establish which revision committed before the same user deploys again.
    const revisions = await inject("GET", `${path}/revisions`);
    assert.equal(revisions.statusCode, 200, revisions.body);
    const history = revisions.json().data;
    assert.equal(history.length, 2);
    const [admitted, original] = history;
    assert.equal(original.id, revision.id);
    assert.ok(Check(RevisionId, admitted.id));
    assert.notEqual(admitted.id, revision.id);

    const later = await inject("POST", `${path}/deploy`, { development: true });
    assert.equal(later.statusCode, 202, later.body);
    const accepted = later.json();
    assert.ok(Check(RevisionId, accepted.data.id));
    assert.notEqual(accepted.data.id, admitted.id);
    assert.ok(Check(RequestId, accepted.meta.requestId));
    assert.notEqual(accepted.meta.requestId, requestId);

    // Under asynchronous Control Plane audit, the lost COMMIT reply cannot
    // enqueue openclaw.agents.deploy without risking a false record on rollback.
    // Recovery identifies the admitted revision through /revisions, records the
    // unconfirmed audit delivery gap, and records subsequent confirmed deploys.
    assert.ok(fixture.state.auditDelivery.health().unconfirmedEvents >= 1);
    const read = await waitFor("subsequent confirmed deploy audit record", async () => {
      const response = await inject("GET", `${path}/audit-events?limit=100`);
      assert.equal(response.statusCode, 200, response.body);
      const page: AgentAuditPage = response.json().data;
      const deployments = page.events
        .filter((event) => event.event === "agent_lifecycle")
        .filter(
          (event) =>
            event.action === "openclaw.agents.deploy" &&
            event.actorId === principal.id &&
            event.outcome === "success",
        );
      return deployments.some((event) => event.requestId === accepted.meta.requestId)
        ? { response, page, deployments }
        : undefined;
    });
    assert.equal(read.page.nextCursor, null);
    const matches = (id: string) =>
      read.deployments
        .filter((event) => event.requestId === id)
        .map((event) => event.agentRevisionId);
    assert.deepEqual(matches(requestId), []);
    assert.deepEqual(matches(accepted.meta.requestId), [accepted.data.id]);
    assert.deepEqual(matches(read.response.json().meta.requestId), []);
  },
);
