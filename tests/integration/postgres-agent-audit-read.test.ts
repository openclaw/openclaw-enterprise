import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { mkdtemp, rename, rm, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import {
  fetchArchiveStatus,
  startArchiveService,
} from "../../apps/controller/src/audit-archive/service.ts";
import { createArchiveEvidenceClient } from "../../apps/controller/src/audit-archive/evidence.ts";
import pg from "pg";
import { Check } from "typebox/value";
import type { TSchema } from "typebox";
import v1Monitoring from "../fixtures/audit-monitoring-v1.json" with { type: "json" };
import {
  InstallationAuditDeliveryHealthResponse,
  InstallationAuditStorageStatusResponse,
} from "../../packages/contracts/src/api/audit-policy.ts";
import {
  archiveSegmentKey,
  createArchiveWriter,
  DependencyUnavailableError,
  PostgresAuditArchiveWorker,
  type ArchiveProgress,
  type ArchiveEvidenceRequest,
} from "../../packages/occ/src/index.ts";

import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import { AgentAuditResponse } from "../../packages/contracts/src/api/agent-audit.ts";
import { RequestId, RevisionId, type AgentAuditPage } from "../../packages/contracts/src/index.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { startAuditTranscriptPeer } from "../helpers/audit-transcript-peer.ts";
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
import { checkAuditArchive } from "./postgres-audit-archive-progress-case.ts";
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
    timeout: 300_000,
  },
  async (t) => {
    // This test rejects audit writes and interrupts COMMIT on its own disposable database.
    const verifiedMigrationUrl = disposableMigrationUrl(
      migrationUrl,
      /^\/openclaw_ci_postgres_agent_audit_read_[a-f0-9]{12}$/,
      "Both roles must use the same disposable Agent audit read database.",
    );
    assert.ok(databaseUrl);
    const adminUrl = new URL(verifiedMigrationUrl);
    adminUrl.username = "postgres";
    adminUrl.password = "openclaw-local-admin";
    const admin = new pg.Client({ connectionString: adminUrl.href });
    await admin.connect();
    try {
      await admin.query(
        "CREATE ROLE occ_archive_writer LOGIN PASSWORD 'occ-archive-writer-test' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS",
      );
    } finally {
      await admin.end();
    }
    const writerUrl = new URL(databaseUrl);
    writerUrl.username = "occ_archive_writer";
    writerUrl.password = "occ-archive-writer-test";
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
    const archiveCredential = randomBytes(48).toString("base64url");
    let availableCredential: string | undefined;
    const credentialSource = async () => availableCredential;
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
      readCredential: credentialSource,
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
    const evidenceClient = createArchiveEvidenceClient(
      `http://127.0.0.1:${serverPort(archiveReader)}/internal/audit-archive/evidence`,
      credentialSource,
    );
    const absentEvidence = await fetch(new URL("/internal/audit-archive/evidence", archiveUrl), {
      method: "POST",
      body: new Uint8Array(),
    });
    assert.equal(absentEvidence.status, 503);
    assert.equal(
      (await fetch(archiveUrl)).status,
      200,
      "status stays available without the read credential",
    );
    let holdEvidence: (() => Promise<void>) | undefined;
    const fixture = await createPostgresAgentApp(t, {
      archiveEvidenceClient: {
        async read(request: Parameters<typeof evidenceClient.read>[0]) {
          const records = await evidenceClient.read(request);
          await holdEvidence?.();
          return records;
        },
      },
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
    await withPool(verifiedMigrationUrl, (migrator: pg.Pool) =>
      migrator.query("SELECT occ.provision_audit_archive_writer()"),
    );
    t.after(async () => {
      await state.auditDelivery.close();
      await auditPool.end();
    });
    t.after(() => proxy.close());
    const { agent, namespace, revision, createRequestId } = await deployAgent("Agent Audit Reader");
    const monitored = (path: string) =>
      inject("GET", path, undefined, app, { prefer: "audit-monitoring=extended" });
    for (const [key, path, schema] of [
      ["health", "/installation/audit-delivery-health", InstallationAuditDeliveryHealthResponse],
      ["storage", "/installation/audit-storage-status", InstallationAuditStorageStatusResponse],
    ] as const) {
      const legacy = await inject("GET", path);
      const opted = await monitored(path);
      assert.equal(legacy.statusCode, 200, legacy.body);
      assert.equal(opted.statusCode, 200, opted.body);
      const baseline = v1Monitoring[key];
      assert.ok(
        Check(baseline.schema as TSchema, legacy.json()),
        "old strict client and new default server",
      );
      assert.ok(
        Check(schema, baseline.example),
        "new client accepts an old server that ignores Prefer",
      );
      assert.ok(Check(schema, opted.json()), "new client and opted-in new server");
      assert.equal(
        Check(baseline.schema as TSchema, opted.json()),
        false,
        "extended fields require opt-in",
      );
      assert.equal(opted.headers["preference-applied"], "audit-monitoring=extended");
    }
    for (const [prefer, selected] of [
      ['note="x,audit-monitoring=extended,y"', false],
      ['note="x\\",audit-monitoring=extended,y"', false],
      ['note="unterminated,audit-monitoring=extended', false],
      ['audit-monitoring=extended, note="unterminated', false],
      ['note="x,audit-monitoring=extended,y", audit-monitoring=extended', true],
      ['note="x\\",y", wait=1, AUDIT-MONITORING=EXTENDED', true],
    ] as const) {
      const response = await inject("GET", "/installation/audit-delivery-health", undefined, app, {
        prefer,
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(
        response.headers["preference-applied"] === "audit-monitoring=extended",
        selected,
        prefer,
      );
      assert.equal(Object.hasOwn(response.json().data.writer, "deliveredEvents"), selected, prefer);
      assert.ok(
        Check(
          selected
            ? InstallationAuditDeliveryHealthResponse
            : (v1Monitoring.health.schema as TSchema),
          response.json(),
        ),
        prefer,
      );
    }
    const archiveStatus = await monitored("/installation/audit-storage-status");
    assert.equal(archiveStatus.statusCode, 200, archiveStatus.body);
    assert.equal(archiveStatus.json().data.archive.state, "available");
    const usedBytes: unknown = archiveStatus.json().data.archive.usedBytes;
    assert.ok(Number.isSafeInteger(usedBytes) && (usedBytes as number) >= 0, String(usedBytes));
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
      const full = await monitored("/installation/audit-storage-status");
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
    const healthyArchiveUrl = archiveUrl;
    const malformedArchive = createServer((_request, reply) =>
      reply.end(
        JSON.stringify({
          state: ["available"],
          locationId: "primary",
          availableBytes: 1,
          totalBytes: 2,
        }),
      ),
    );
    await new Promise<void>((resolve) => malformedArchive.listen(0, "127.0.0.1", resolve));
    try {
      archiveUrl = `http://127.0.0.1:${serverPort(malformedArchive)}/internal/audit-archive/status`;
      const malformed = await inject("GET", "/installation/audit-storage-status");
      assert.equal(malformed.statusCode, 200);
      assert.equal(malformed.json().data.archive.state, "unavailable");
      assert.ok(malformed.json().data.metadata.totalRelationBytes > 0);
    } finally {
      archiveUrl = healthyArchiveUrl;
      await new Promise<void>((resolve, reject) =>
        malformedArchive.close((error) => (error ? reject(error) : resolve())),
      );
    }
    // Detaching the archive changes its status, while the ordinary Agent deployment still succeeds.
    await rename(archiveDirectory, `${archiveDirectory}-detached`);
    const unavailable = await monitored("/installation/audit-storage-status");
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
    availableCredential = archiveCredential;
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
    await t.test("strict page disclosure and revocation use a scoped API", async (child) => {
      const { expectDenied: expectDeniedPage } = await checkDisclosure(child, {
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
    });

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
        const health = await monitored("/installation/audit-delivery-health");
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
    assert.equal((await inject("GET", auditPath)).statusCode, 200);
    await waitUntil(
      "the gap record to close the incident",
      () => state.auditDelivery.health().firstFailureAt === undefined,
    );
    const afterIncident = await inject("GET", "/installation/audit-delivery-health");
    assert.equal(afterIncident.statusCode, 200, afterIncident.body);
    assert.equal(afterIncident.json().data.writer.firstFailureAt, undefined);
    assert.equal(
      afterIncident.json().data.writer.lastFailureAt,
      undefined,
      "failure times end with the incident",
    );
    assert.ok(
      (await monitored("/installation/audit-delivery-health")).json().data.writer.lastFailureAt,
    );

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
    const checkWriter = async (child: TestContext) => {
      state.stopAuditLifecycle();
      try {
        await checkAuditArchive(child, {
          migrationUrl: verifiedMigrationUrl,
          writerUrl: writerUrl.href,
          appPool: pool,
          directory: archiveDirectory,
          installationId: fixture.controller.installation.id,
          namespaceId: namespace.id,
          agentId: agent.id,
          actorId: principal.id,
          report: (progress) => {
            measuredArchiveProgress = progress;
          },
        });
      } finally {
        state.startAuditLifecycle();
      }
      const status = await monitored("/installation/audit-storage-status");
      assert.equal(status.statusCode, 200, status.body);
      assert.equal(status.json().data.archive.progress.scope, "archive_worker_process");
      assert.equal((await inject("GET", agentPath)).statusCode, 200);
    };
    await t.test(
      "unified Agent pages use indexed segments without SQL bodies and reauthorize after private archive I/O",
      async (child) => {
        const target = other;
        const base = `${otherPath}/audit-events`;
        await grantAuditRead(fixture, `/namespaces/${target.namespace.id}/iam`, target.agent.id);
        const end = new Date(Date.now() - 30 * 60_000).toISOString();
        const sessionId = randomUUID();
        const turnId = randomUUID();
        const messageId = randomUUID();
        const transcript = await startAuditTranscriptPeer(child, {
          gatewayKey: auditGatewayKey,
          sessionId,
        });
        transcript.messages.set(messageId, {
          role: "user",
          content: "archived input",
          __openclaw: { id: messageId, runId: turnId },
        });
        const serving = fixture.computeDriver;
        const previousEndpoint = serving.getGatewayEndpoint;
        serving.getGatewayEndpoint = () => transcript.endpoint;
        child.after(() => {
          if (previousEndpoint) {
            serving.getGatewayEndpoint = previousEndpoint;
          } else {
            delete serving.getGatewayEndpoint;
          }
        });
        fixture.controller.selectDriver("compute", serving.id);
        const turnEventId = `aud_${randomUUID()}`;
        const chatEventId = `aud_${randomUUID()}`;
        const at = new Date(end).getTime();
        const completionIdHash = createHash("sha256")
          .update(`audit-chat-completion-v1:${turnId}`)
          .digest("hex");
        await pool.query(
          `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) VALUES
          ($1,$2,'runtime_activity',$3,'openclaw.runtime.turn.started',$4,'agent',$5,'success',$6::jsonb),
          ($7,$8,'mutation',$3,'openclaw.agents.chat.completed',$4,'agent',$5,'success',$9::jsonb)`,
          [
            turnEventId,
            new Date(at + 1).toISOString(),
            fixture.principal.id,
            target.namespace.id,
            target.agent.id,
            JSON.stringify({
              agentRevisionId: target.revision.id,
              runtimeSource: "openclaw",
              sessionId,
              turnId,
              messageId,
              messageLink: "linked",
            }),
            chatEventId,
            new Date(at - 1).toISOString(),
            JSON.stringify({
              revisionId: target.revision.id,
              messageCount: 1,
              completionIdHash,
              startedAt: new Date(at - 1).toISOString(),
              finishedAt: new Date(at - 1).toISOString(),
            }),
          ],
        );
        const approvalId = randomUUID();
        const toolCallId = randomUUID();
        const reasonMessageId = randomUUID();
        const hiddenLinkId = `aud_${randomUUID()}`;
        const verdictId = `aud_${randomUUID()}`;
        const conflictingVerdictId = `aud_${randomUUID()}`;
        const review = {
          agentRevisionId: target.revision.id,
          runtimeSource: "openclaw",
          sessionId,
          turnId,
          toolCallId,
          toolName: "exec",
          approvalId,
          observedBy: "runtime",
        };
        await pool.query(
          `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) VALUES
          ($1,$2,'runtime_activity',$3,'openclaw.runtime.approval.resolved',$4,'agent',$5,'success',$6::jsonb),
          ($7,$8,'runtime_activity',$3,'openclaw.runtime.approval.resolved',$4,'agent',$5,'success',$9::jsonb),
          ($10,$11,'runtime_activity',$3,'openclaw.runtime.tool_content.linked',$4,'agent',$5,'success',$12::jsonb)`,
          [
            verdictId,
            new Date(at + 2).toISOString(),
            fixture.principal.id,
            target.namespace.id,
            target.agent.id,
            JSON.stringify({
              ...review,
              reviewerType: "auto",
              decision: "allow-once",
              reviewTrigger: "unavailable",
            }),
            conflictingVerdictId,
            new Date(at + 3).toISOString(),
            JSON.stringify({
              ...review,
              reviewerType: "auto",
              decision: "deny",
              reviewTrigger: "unavailable",
            }),
            hiddenLinkId,
            new Date(at - 5).toISOString(),
            JSON.stringify({
              ...review,
              contentKind: "classifierReason",
              transcriptMessageId: reasonMessageId,
              reviewStatus: "approved",
            }),
          ],
        );
        const continuations: { path: string; page: AgentAuditPage }[] = [];
        const readPage = async (path: string) => {
          const reply = await inject("GET", path);
          assert.equal(reply.statusCode, 200, reply.body);
          const body: unknown = reply.json();
          assert.ok(Check(AgentAuditResponse, body));
          return body.data;
        };
        const pages = async (version: 5 | 6, capture = false) => {
          const events: AgentAuditPage["events"] = [];
          let query = `end=${encodeURIComponent(end)}&limit=2&projectionVersion=${version}`;
          for (let i = 0; i < 100; i++) {
            const path = `${base}?${query}`;
            const page = await readPage(path);
            if (capture && i > 0) {
              continuations.push({ path, page });
            }
            events.push(...page.events);
            if (!page.nextCursor) {
              return events;
            }
            query = `cursor=${encodeURIComponent(page.nextCursor)}&projectionVersion=${version}`;
          }
          throw new Error("The Agent page did not terminate.");
        };
        // Capture SQL-only continuations before the first real publication.
        assert.equal((await pool.query("SELECT 1 FROM occ.audit_archive_read_volume")).rowCount, 0);
        const before5 = await pages(5, true);
        const before6 = await pages(6, true);
        const verifySqlCursors = async () => {
          for (const version of [5, 6]) {
            assert.ok(continuations.some(({ page }) => page.projectionVersion === version));
          }
          for (const { path, page } of continuations) {
            const actual = await readPage(path);
            // Tokens are randomized. Compare the window, evidence and exact page boundary.
            assert.deepEqual(
              { ...actual, nextCursor: actual.nextCursor !== null },
              { ...page, nextCursor: page.nextCursor !== null },
            );
          }
        };
        assert.ok(before5.length >= 3 && before6.length > before5.length);
        assert.equal(before6.find((event) => event.id === chatEventId)?.event, "http_chat");
        const chat = before6.find((event) => event.id === chatEventId);
        assert.ok(chat?.event === "http_chat" && chat.turnId === turnId);
        assert.ok(
          !before6.some((event) => event.id === turnEventId),
          "the supporting turn is outside this window",
        );
        assert.ok(!before6.some((event) => event.id === hiddenLinkId));
        const ids = [
          ...before6.map((event) => event.id),
          turnEventId,
          verdictId,
          conflictingVerdictId,
          hiddenLinkId,
        ];
        const retryRuntime = before5.find((event) => event.event === "runtime_activity")!;
        assert.ok(retryRuntime);
        const protectedEvent = before6.find(
          (event) =>
            event.event === "agent_activity" &&
            event.content.some((item) => "ref" in item && item.ref),
        );
        assert.ok(protectedEvent?.event === "agent_activity");
        const descriptor = protectedEvent.content.find((item) => "ref" in item && item.ref)!;
        assert.ok("ref" in descriptor && descriptor.ref);
        const iam = `/namespaces/${target.namespace.id}/iam`;
        const role = await inject("POST", `${iam}/roles`, {
          permissions: [{ action: "read_audit_content", resourceKind: "agent" }],
        });
        assert.equal(role.statusCode, 201, role.body);
        const binding = await inject("POST", `${iam}/access-bindings`, {
          subjectKind: "identity",
          subjectId: fixture.principal.id,
          roleId: role.json().data.id,
          resourceKind: "agent",
          resourceId: target.agent.id,
        });
        assert.equal(binding.statusCode, 201, binding.body);
        const contentPath = `${base}/${protectedEvent.id}/content/${descriptor.ref}`;
        const contentBefore = await inject("GET", contentPath);
        assert.equal(contentBefore.statusCode, 200, contentBefore.body);
        const messagePath = `${base}/${turnEventId}/message`;
        const messageBefore = await inject("GET", messagePath);
        assert.equal(messageBefore.statusCode, 200, messageBefore.body);
        const hiddenPath = `${base}/${hiddenLinkId}/message`;
        const hiddenBefore = await inject("GET", hiddenPath);
        assert.equal(hiddenBefore.statusCode, 404, hiddenBefore.body);
        assert.equal(hiddenBefore.json().error.reason, undefined);
        // The preceding lifecycle cases purge their own tombstones. Give this
        // retained Agent an independent revision and exact grant.
        const deleted = { namespace_id: target.namespace.id, agent_id: `agt_${randomUUID()}` };
        const deletedRevisionId = `rev_${randomUUID()}`;
        const deletedEventId = `aud_${randomUUID()}`;
        await withPool(verifiedMigrationUrl, async (migrator: pg.Pool) => {
          await migrator.query(
            "INSERT INTO occ.deleted_agents(namespace_id,agent_id,name,deleted_by_actor_id,deleted_at) VALUES($1,$2,'Archived Agent',$3,clock_timestamp())",
            [deleted.namespace_id, deleted.agent_id, fixture.principal.id],
          );
          await migrator.query(
            "INSERT INTO occ.deleted_agent_revisions(namespace_id,agent_id,revision_id) VALUES($1,$2,$3)",
            [deleted.namespace_id, deleted.agent_id, deletedRevisionId],
          );
        });
        await grantAuditRead(fixture, iam, deleted.agent_id);
        await pool.query(
          "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details) VALUES($1,$2,'mutation',$3,'openclaw.agents.deploy',$4,'agent_revision',$5,'success','{}')",
          [
            deletedEventId,
            new Date(at - 100).toISOString(),
            fixture.principal.id,
            deleted.namespace_id,
            deletedRevisionId,
          ],
        );
        const gapId = `aud_${randomUUID()}`;
        const gapScope = {
          installationId: fixture.controller.installation.id,
          namespaceId: null,
          agentId: null,
        };
        await pool.query(
          "INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,resource_kind,resource_id,outcome,details) VALUES($1,$2,'mutation',$3,'audit.collection_gap.observed','installation',$4,'failure',$5::jsonb)",
          [
            gapId,
            new Date(at - 200).toISOString(),
            fixture.principal.id,
            fixture.controller.installation.id,
            JSON.stringify({
              affectedSource: "occ",
              lostEventCount: 1,
              unconfirmedEventCount: 1,
              reasonCode: "AUDIT_DELIVERY_UNCONFIRMED",
            }),
          ],
        );
        const deletedScope = {
          installationId: fixture.controller.installation.id,
          namespaceId: deleted.namespace_id,
          agentId: deleted.agent_id,
        };
        const deletedPath = `/namespaces/${deleted.namespace_id}/agents/${deleted.agent_id}/audit-events?end=${encodeURIComponent(end)}&projectionVersion=6`;
        const deletedBefore = await inject("GET", deletedPath);
        assert.equal(deletedBefore.statusCode, 200, deletedBefore.body);
        assert.ok(
          deletedBefore
            .json()
            .data.events.some((event: { id: string }) => event.id === deletedEventId),
        );
        // Separate the turn and its chat by more than a segment in ledger order.
        // These requests belong to another Agent and must never enter the page.
        await pool.query(
          `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome)
          SELECT 'aud_'||gen_random_uuid(),$1,'api_request',$2,'openclaw.api.request.result',$3,'agent',$4,'success'
          FROM generate_series(1,1024)`,
          [end, principal.id, namespace.id, agent.id],
        );
        await child.test(
          "the archive writer publishes, removes and recovers segments",
          checkWriter,
        );
        state.stopAuditLifecycle();
        child.after(() => state.startAuditLifecycle());
        const archivePool = new pg.Pool({
          connectionString: writerUrl.href,
          max: 1,
          options: "-c occ.control_plane_audit_max_bytes=1",
        });
        const worker = new PostgresAuditArchiveWorker({
          pool: archivePool,
          writer: createArchiveWriter({ primary: archiveDirectory }),
          locationId: "primary",
          minimumAgeSeconds: 604800,
          pressurePercent: 85,
        });
        try {
          const scope = {
            installationId: fixture.controller.installation.id,
            namespaceId: target.namespace.id,
            agentId: target.agent.id,
          };
          const volume = (
            await pool.query(
              'SELECT installation_id AS "installationId",location_id AS "locationId",volume_id AS "volumeId" FROM occ.audit_archive_read_volume',
            )
          ).rows[0];
          const member = async (eventId: string) => {
            const result = await pool.query<ArchiveEvidenceRequest["members"][number]>(
              `SELECT event_id AS id,segment_id::text AS "segmentId",ordinal,sha256,bytes,row_count AS "rowCount",
                      action,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt"
                 FROM occ.audit_archive_read_members WHERE event_id=$1`,
              [eventId],
            );
            assert.equal(result.rowCount, 1, eventId);
            return result.rows[0]!;
          };
          const readRecord = async (eventId: string) => {
            const result = await evidenceClient.read({
              volume,
              scope,
              members: [await member(eventId)],
            });
            return result.records[0]!;
          };
          const removeEvents = (eventIds: string[]) =>
            withPool(verifiedMigrationUrl, async (migrator: pg.Pool) => {
              const c = await migrator.connect();
              try {
                await c.query("BEGIN");
                await c.query("SET LOCAL occ.audit_retention_delete='on'");
                await c.query("DELETE FROM occ.audit_events WHERE id=ANY($1::text[])", [eventIds]);
                await c.query("COMMIT");
              } catch (error) {
                await c.query("ROLLBACK");
                throw error;
              } finally {
                c.release();
              }
            });
          const turnMember = await member(turnEventId);
          const chatMember = await member(chatEventId);
          assert.notEqual(turnMember.segmentId, chatMember.segmentId);
          const turnSegment = join(archiveDirectory, archiveSegmentKey(turnMember.segmentId));
          const original = await readFile(turnSegment);
          const changed = Buffer.from(original);
          changed[changed.length - 1] = changed[changed.length - 1]! ^ 1;
          await writeFile(turnSegment, changed);
          try {
            const corrupt = await inject(
              "GET",
              `${base}?end=${encodeURIComponent(end)}&projectionVersion=6`,
            );
            assert.equal(corrupt.statusCode, 503, corrupt.body);
          } finally {
            await writeFile(turnSegment, original);
          }
          await rename(turnSegment, `${turnSegment}.detached`);
          try {
            const corrupt = await inject(
              "GET",
              `${base}?end=${encodeURIComponent(end)}&projectionVersion=6`,
            );
            assert.equal(corrupt.statusCode, 503, corrupt.body);
          } finally {
            await rename(`${turnSegment}.detached`, turnSegment);
          }
          availableCredential = undefined;
          const unavailableCredential = await inject(
            "GET",
            `${base}?end=${encodeURIComponent(end)}&projectionVersion=6`,
          );
          assert.equal(unavailableCredential.statusCode, 503, unavailableCredential.body);
          assert.equal((await inject("GET", otherPath)).statusCode, 200);
          availableCredential = archiveCredential;
          assert.deepEqual(await pages(5), before5);
          assert.deepEqual(await pages(6), before6);
          await verifySqlCursors();
          await pool.query(
            `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details)
            SELECT 'aud_'||gen_random_uuid(),$1::timestamptz,'runtime_activity',$2,'agent.tool_attempt.authorized',$3,'agent',$4,'success',jsonb_build_object('runtimeSource','openclaw') FROM generate_series(1,16384)`,
            [end, fixture.principal.id, target.namespace.id, target.agent.id],
          );
          const filteredFirst = await inject(
            "GET",
            `${base}?end=${encodeURIComponent(end)}&limit=2&projectionVersion=5`,
          );
          assert.equal(filteredFirst.statusCode, 200, filteredFirst.body);
          assert.deepEqual(filteredFirst.json().data.events, before5.slice(0, 2));
          assert.ok(filteredFirst.json().data.nextCursor);
          const filteredNext = await inject(
            "GET",
            `${base}?cursor=${encodeURIComponent(filteredFirst.json().data.nextCursor)}&projectionVersion=5`,
          );
          assert.equal(filteredNext.statusCode, 200, filteredNext.body);
          assert.deepEqual(filteredNext.json().data.events, before5.slice(2, 4));
          await withPool(verifiedMigrationUrl, async (migrator: pg.Pool) => {
            const c = await migrator.connect();
            try {
              await c.query("BEGIN");
              await c.query("SET LOCAL occ.audit_retention_delete='on'");
              await c.query(
                "DELETE FROM occ.audit_events WHERE namespace_id=$1 AND resource_id=$2 AND action='agent.tool_attempt.authorized' AND occurred_at=$3::timestamptz",
                [target.namespace.id, target.agent.id, end],
              );
              await c.query("COMMIT");
            } finally {
              c.release();
            }
          });
          const overlapIndex = join(archiveDirectory, archiveSegmentKey(chatMember.segmentId));
          await rename(overlapIndex, `${overlapIndex}.detached`);
          try {
            const unavailable = await inject(
              "GET",
              `${base}?end=${encodeURIComponent(end)}&projectionVersion=6`,
            );
            assert.equal(unavailable.statusCode, 503, unavailable.body);
          } finally {
            await rename(`${overlapIndex}.detached`, overlapIndex);
          }
          // The membership FK makes physical deletion an expiry or purge. Hide
          // all archived source rows from the API role in this disposable database.
          // Keep the writer, real segment membership and deletion cascade intact.
          await withPool(verifiedMigrationUrl, async (migrator: pg.Pool) => {
            await migrator.query(`CREATE POLICY archive_reader_only_hot ON occ.audit_events
              FOR SELECT TO occ_app USING (NOT EXISTS (SELECT 1 FROM occ.audit_archive_read_members m WHERE m.event_id=id));
              CREATE POLICY archive_reader_inserts ON occ.audit_events FOR INSERT TO occ_app WITH CHECK(true);
              CREATE POLICY archive_writer_reads ON occ.audit_events FOR SELECT TO occ_archive_writer USING(true);
              ALTER TABLE occ.audit_events ENABLE ROW LEVEL SECURITY`);
          });
          assert.equal(
            (
              await pool.query(
                "SELECT count(*)::int n FROM occ.audit_events WHERE id=ANY($1::text[])",
                [ids],
              )
            ).rows[0].n,
            0,
          );
          assert.deepEqual(await pages(5), before5);
          assert.deepEqual(await pages(6), before6);
          await verifySqlCursors();
          const gapMember = await member(gapId);
          const gapEvidence = await evidenceClient.read({
            volume,
            scope: gapScope,
            members: [gapMember],
          });
          await assert.rejects(
            evidenceClient.read({ volume, scope, members: [gapMember] }),
            DependencyUnavailableError,
          );
          await assert.rejects(
            evidenceClient.read({ volume, scope: deletedScope, members: [chatMember] }),
            DependencyUnavailableError,
          );
          assert.equal(gapEvidence.records[0]?.action, "audit.collection_gap.observed");
          assert.equal(
            (await pool.query("SELECT 1 FROM occ.audit_events WHERE id=$1", [gapId])).rowCount,
            0,
          );
          const deletedAfter = await inject("GET", deletedPath);
          assert.equal(deletedAfter.statusCode, 200, deletedAfter.body);
          assert.deepEqual(deletedAfter.json().data.events, deletedBefore.json().data.events);
          const contentAfter = await inject("GET", contentPath);
          assert.equal(contentAfter.statusCode, 200, contentAfter.body);
          assert.deepEqual(contentAfter.json().data, contentBefore.json().data);
          const messageAfter = await inject("GET", messagePath);
          assert.equal(messageAfter.statusCode, 200, messageAfter.body);
          assert.deepEqual(messageAfter.json().data, messageBefore.json().data);
          const hiddenAfter = await inject("GET", hiddenPath);
          assert.equal(hiddenAfter.statusCode, 404, hiddenAfter.body);
          assert.equal(hiddenAfter.json().error.reason, undefined);
          assert.ok(!transcript.fetched.includes(reasonMessageId));
          const withheld = await pool.query(
            "SELECT identity_sha256 FROM occ.audit_review_withholding WHERE namespace_id=$1 AND agent_id=$2 AND identity_sha256=occ.audit_review_identity($3::jsonb)",
            [target.namespace.id, target.agent.id, JSON.stringify(review)],
          );
          assert.match(withheld.rows[0].identity_sha256, /^[a-f0-9]{64}$/u);
          const strict = await createPostgresAgentApp(child, {
            label: "agent-audit",
            authSecret,
            requestAudit: true,
            requireDisclosureReceipt: true,
            archiveEvidenceClient: evidenceClient,
            appOptions: { agentAuditCursorSecret: authSecret },
          });
          child.after(() => strict.state.auditDelivery.close());
          const strictPath = `${base}?end=${encodeURIComponent(end)}&limit=2&projectionVersion=6`;
          const strictRead = () => fixture.inject("GET", strictPath, undefined, strict.app);
          const confirmed = await strictRead();
          assert.equal(confirmed.statusCode, 200, confirmed.body);
          assert.equal(
            (
              await pool.query(
                "SELECT count(*)::int n FROM occ.audit_events WHERE action='openclaw.audit.agent.read' AND details->'__occAuditMetadata'->>'requestId'=$1",
                [confirmed.json().meta.requestId],
              )
            ).rows[0].n,
            1,
          );
          await withPool(verifiedMigrationUrl, async (migrator: pg.Pool) => {
            await migrator.query(
              "ALTER TABLE occ.audit_events ADD CONSTRAINT reject_archive_disclosure CHECK (action<>'openclaw.audit.agent.read') NOT VALID",
            );
            try {
              const refused = await strictRead();
              assert.equal(refused.statusCode, 503, refused.body);
              assert.equal(refused.json().data, undefined);
              assert.equal((await inject("GET", otherPath)).statusCode, 200);
            } finally {
              await migrator.query(
                "ALTER TABLE occ.audit_events DROP CONSTRAINT reject_archive_disclosure",
              );
            }
          });
          // A delivery retry retains the original event's global identity, scope and position.
          const retry = await readRecord(retryRuntime.id);
          await withPool(verifiedMigrationUrl, async (migrator: pg.Pool) => {
            for (const [action, owner] of [
              [retry.action, retry.resourceId],
              ["openclaw.runtime.turn.completed", retry.resourceId],
              [retry.action, deleted.agent_id],
            ]) {
              const attempt = await migrator.query(
                `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details)
                VALUES($1,$2::timestamptz+interval '1 second',$3,$4,$5,$6,$7,$8,$9,$10::jsonb) ON CONFLICT (id) DO NOTHING`,
                [
                  retry.id,
                  retry.occurredAt,
                  retry.kind,
                  retry.actorId,
                  action,
                  retry.namespaceId,
                  retry.resourceKind,
                  owner,
                  retry.outcome,
                  retry.details,
                ],
              );
              assert.equal(attempt.rowCount, 0);
            }
          });
          assert.deepEqual(await pages(5), before5);
          assert.deepEqual(
            (await inject("GET", deletedPath)).json().data.events,
            deletedBefore.json().data.events,
          );
          const index = join(
            archiveDirectory,
            archiveSegmentKey((await member(ids[0]!)).segmentId),
          );
          await rename(index, `${index}.detached`);
          try {
            const missing = await inject(
              "GET",
              `${base}?end=${encodeURIComponent(end)}&projectionVersion=6`,
            );
            assert.equal(missing.statusCode, 503, missing.body);
          } finally {
            await rename(`${index}.detached`, index);
          }
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          holdEvidence = async () => {
            entered.resolve();
            await release.promise;
          };
          const pending = inject(
            "GET",
            `${base}?end=${encodeURIComponent(end)}&projectionVersion=6`,
          );
          await entered.promise;
          const deny = `rst_${randomUUID()}`;
          try {
            await pool.query(
              "INSERT INTO occ.iam_restrictions(id,action,resource_kind,resource_id,effect) VALUES($1,'read_audit','agent',$2,'deny')",
              [deny, target.agent.id],
            );
            release.resolve();
            assert.equal((await pending).statusCode, 403);
          } finally {
            release.resolve();
            holdEvidence = undefined;
            await withPool(verifiedMigrationUrl, (migrator: pg.Pool) =>
              migrator.query("DELETE FROM occ.iam_restrictions WHERE id=$1", [deny]),
            );
          }
          const publishing = await archivePool.connect();
          try {
            await publishing.query("BEGIN");
            await publishing.query(
              "SELECT 1 FROM occ.audit_archive_members WHERE event_id=$1 FOR UPDATE",
              [chatEventId],
            );
            const duringPublication = await inject(
              "GET",
              `${base}?end=${encodeURIComponent(end)}&projectionVersion=6`,
            );
            assert.equal(duringPublication.statusCode, 503, duringPublication.body);
          } finally {
            await publishing.query("ROLLBACK");
            publishing.release();
          }
          assert.deepEqual(await pages(5), before5);
          const generationEntered = Promise.withResolvers<void>();
          const generationRelease = Promise.withResolvers<void>();
          holdEvidence = async () => {
            generationEntered.resolve();
            await generationRelease.promise;
          };
          const generationRead = inject(
            "GET",
            `${base}?end=${encodeURIComponent(end)}&projectionVersion=6`,
          );
          await generationEntered.promise;
          try {
            // A real deletion removes a cross-window verdict and the writer
            // replaces its segment while the API has already read the old bytes.
            await removeEvents([conflictingVerdictId]);
            await worker.runOnce();
            assert.equal(worker.progress().reasonCode, null);
            assert.equal(
              (
                await pool.query("SELECT 1 FROM occ.audit_archive_read_members WHERE event_id=$1", [
                  conflictingVerdictId,
                ])
              ).rowCount,
              0,
            );
            generationRelease.resolve();
            assert.equal((await generationRead).statusCode, 503);
          } finally {
            generationRelease.resolve();
            holdEvidence = undefined;
          }
          assert.equal((await inject("GET", hiddenPath)).statusCode, 404);
          const identityEntered = Promise.withResolvers<void>();
          const identityRelease = Promise.withResolvers<void>();
          holdEvidence = async () => {
            identityEntered.resolve();
            await identityRelease.promise;
          };
          const identityRead = inject(
            "GET",
            `${base}?end=${encodeURIComponent(end)}&projectionVersion=6`,
          );
          await identityEntered.promise;
          try {
            await archivePool.query(
              "UPDATE occ.audit_archive_state SET volume_id=$2 WHERE installation_id=$1",
              [scope.installationId, randomUUID()],
            );
            identityRelease.resolve();
            assert.equal((await identityRead).statusCode, 503);
          } finally {
            identityRelease.resolve();
            holdEvidence = undefined;
            await archivePool.query(
              "UPDATE occ.audit_archive_state SET volume_id=$2 WHERE installation_id=$1",
              [scope.installationId, volume.volumeId],
            );
          }
          // Over a thousand indexed records with tied timestamps, plus newer SQL-only events.
          const template = retry;
          const seed = async (count: number, offset: number) =>
            pool.query<{ id: string; at: string }>(
              `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details)
           SELECT 'aud_'||gen_random_uuid()::text,$1::timestamptz-(n*2-$2)*interval '1 millisecond',$3,$4,$5,$6,$7,$8,$9,$10::jsonb FROM generate_series(1,$11) n
           RETURNING id,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
              [
                end,
                offset,
                template.kind,
                template.actorId,
                template.action,
                template.namespaceId,
                template.resourceKind,
                template.resourceId,
                template.outcome,
                template.details,
                count,
              ],
            );
          const archived = (await seed(1105, 0)).rows;
          // A v5 lookahead must also get past a dense, already published v6
          // prefix with no SQL bodies visible to the application role.
          const authorization = before6.find(
            (event) =>
              event.event === "runtime_activity" &&
              event.action === "agent.tool_attempt.authorized",
          );
          assert.ok(authorization);
          const authorizationRecord = await readRecord(authorization.id);
          const prefix = await pool.query<{ id: string }>(
            `INSERT INTO occ.audit_events(id,occurred_at,kind,actor_id,action,namespace_id,resource_kind,resource_id,outcome,details)
             SELECT 'aud_'||gen_random_uuid(),$1,'runtime_activity',$2,$3,$4,'agent',$5,'success',
               $6::jsonb || jsonb_build_object('attemptId',gen_random_uuid()::text)
             FROM generate_series(1,16384) RETURNING id`,
            [
              end,
              template.actorId,
              authorizationRecord.action,
              scope.namespaceId,
              scope.agentId,
              authorizationRecord.details,
            ],
          );
          const publishedIds = [...archived, ...prefix.rows].map((row) => row.id);
          assert.equal(publishedIds.length, 1105 + 16384);
          // A slow host can need more than one bounded writer pass.
          let indexedCount = 0;
          for (let pass = 0; pass < 4 && indexedCount < publishedIds.length; pass++) {
            await worker.runOnce();
            assert.equal(worker.progress().reasonCode, null);
            const indexed = await pool.query(
              "SELECT count(*)::int n FROM occ.audit_archive_read_members WHERE event_id=ANY($1::text[])",
              [publishedIds],
            );
            indexedCount = indexed.rows[0].n;
          }
          assert.equal(indexedCount, publishedIds.length);
          assert.equal(
            (
              await pool.query(
                "SELECT count(*)::int n FROM occ.audit_events WHERE id=ANY($1::text[])",
                [publishedIds],
              )
            ).rows[0].n,
            0,
          );
          const hot = (await seed(60, 1)).rows;
          const expected = [
            ...archived,
            ...hot,
            ...before5.map((event) => ({ id: event.id, at: event.occurredAt })),
          ]
            .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
            .slice(0, 100)
            .map((row) => row.id);
          const throughTurn = encodeURIComponent(new Date(at + 1).toISOString());
          const turnPage = await inject(
            "GET",
            `${base}?end=${throughTurn}&limit=1&projectionVersion=5`,
          );
          assert.equal(turnPage.statusCode, 200, turnPage.body);
          const turnData: AgentAuditPage = turnPage.json().data;
          assert.deepEqual(
            turnData.events.map((event) => event.id),
            [turnEventId],
          );
          assert.ok(turnData.nextCursor);
          const lookahead = await inject(
            "GET",
            `${base}?cursor=${encodeURIComponent(turnData.nextCursor)}`,
          );
          assert.equal(lookahead.statusCode, 200, lookahead.body);
          assert.equal(lookahead.json().data.events[0].id, expected[0]);
          const first = await inject("GET", `${base}?end=${encodeURIComponent(end)}&limit=50`);
          assert.equal(first.statusCode, 200, first.body);
          assert.ok(first.json().data.nextCursor);
          const second = await inject(
            "GET",
            `${base}?cursor=${encodeURIComponent(first.json().data.nextCursor)}`,
          );
          assert.equal(second.statusCode, 200, second.body);
          assert.deepEqual(
            [...first.json().data.events, ...second.json().data.events].map(
              (event: { id: string }) => event.id,
            ),
            expected,
          );
          // The last two review events release the withholding digest on deletion.
          await removeEvents([verdictId, hiddenLinkId]);
          assert.equal(
            (
              await pool.query(
                "SELECT count(*)::int n FROM occ.audit_review_withholding WHERE namespace_id=$1 AND agent_id=$2 AND identity_sha256=occ.audit_review_identity($3::jsonb)",
                [target.namespace.id, target.agent.id, JSON.stringify(review)],
              )
            ).rows[0].n,
            0,
          );
        } finally {
          await worker.stop();
          await archivePool.end();
          await withPool(verifiedMigrationUrl, (migrator: pg.Pool) =>
            migrator.query(`
            ALTER TABLE occ.audit_events DISABLE ROW LEVEL SECURITY;
            DROP POLICY IF EXISTS archive_reader_only_hot ON occ.audit_events;
            DROP POLICY IF EXISTS archive_reader_inserts ON occ.audit_events;
            DROP POLICY IF EXISTS archive_writer_reads ON occ.audit_events;`),
          );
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
