import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import pg, { type Pool } from "pg";

import { KubernetesManifestPlatformDriver } from "../../apps/controller/src/drivers/platform/manifest.ts";
import { createOccLogger } from "../../apps/controller/src/logging.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { auditContentCipher } from "../../packages/audit/src/index.ts";
import { NamespaceListResponse } from "../../packages/contracts/src/index.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { createFixtureResponse } from "../helpers/console-fixture-response.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { jsonLineDestination, requireLogRecord } from "../helpers/json-lines.ts";
import { workspaceSetupFixture } from "../helpers/kubernetes-workspace-setup.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, disposableMigrationUrl, withPool } from "../helpers/postgres-database.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { callbackGate, waitFor, waitUntil, within } from "../helpers/wait-for.ts";

const authSecret = "request-audit-postgres-auth-secret-minimum-32";
const fixtureUrl = process.env.OCC_TEST_API_REQUEST_AUDIT_MIGRATION_DATABASE_URL;
const postgresRequestAudit = {
  skip: fixtureUrl ? false : "Prepare the dedicated postgres-platform file fixture.",
  timeout: 30_000,
};
const admittedAction = "openclaw.api.request.admitted";
const resultAction = "openclaw.api.request.result";

function apiRequestAuditMigrationUrl(): string {
  return disposableMigrationUrl(
    fixtureUrl,
    /^\/openclaw_ci_postgres_api_request_audit_[a-f0-9]{12}$/,
    "Both roles must use the same disposable API request audit database.",
  );
}

async function withRejectedAuditRows<T>(migrator: Pool, check: string, run: () => Promise<T>) {
  // NOT VALID leaves earlier observations intact and still rejects new inserts.
  await migrator.query(`ALTER TABLE occ.audit_events
    ADD CONSTRAINT reject_request_audit CHECK (${check}) NOT VALID`);
  try {
    return await run();
  } finally {
    await migrator.query("ALTER TABLE occ.audit_events DROP CONSTRAINT reject_request_audit");
  }
}

test(
  "PostgreSQL asynchronously records scoped API observations across the route inventory",
  postgresRequestAudit,
  async (t) => {
    apiRequestAuditMigrationUrl();
    const { app, pool, state, principal, inject, deployAgent } = await createPostgresAgentApp(t, {
      label: "api-audit",
      authSecret,
      requestAudit: true,
    });
    const created = await inject("POST", "/namespaces", { name: `API audit ${randomUUID()}` });
    assert.equal(created.statusCode, 201, created.body);
    const namespace = created.json().data;
    const read = await inject("GET", `/namespaces/${namespace.id}`);
    const head = await inject("HEAD", `/namespaces/${namespace.id}`);
    const invalid = await inject("POST", "/namespaces", {});
    const refused = await app.inject({
      method: "GET",
      url: "/namespaces",
      headers: { host: "127.0.0.1", "x-request-id": "caller-selected-id" },
    });
    assert.equal(refused.statusCode, 401);
    assert.match(String(refused.headers["x-request-id"]), /^req_[0-9a-f-]+$/);
    const { agent, namespace: agentNamespace } = await deployAgent("API audit Agent");
    const agentPath = `/namespaces/${agentNamespace.id}/agents/${agent.id}`;
    const agentRead = await inject("GET", agentPath);
    const wrongScope = await inject("GET", `/namespaces/${namespace.id}/agents/${agent.id}`);
    await pool.query(
      `INSERT INTO occ.iam_restrictions (id, namespace_id, action, resource_kind, resource_id, effect) VALUES ($1,$2,'delete','agent',$3,'deny')`,
      [`restriction-${randomUUID()}`, agentNamespace.id, agent.id],
    );
    const denied = await inject("DELETE", agentPath);
    assert.equal(denied.statusCode, 403);
    const automation = await inject(
      "POST",
      `/namespaces/${agentNamespace.id}/iam/service-principals`,
      {},
    );
    assert.equal(automation.statusCode, 201);
    const key = await inject("POST", "/api/auth/service-keys", {
      servicePrincipalId: automation.json().data.id,
      namespaceId: agentNamespace.id,
      name: "request-audit-key",
    });
    assert.equal(key.statusCode, 201);
    const revoke = await inject("DELETE", `/api/auth/service-keys/${key.json().data.id}`);
    assert.equal(revoke.statusCode, 200);
    const installationResource = {
      kind: "installation",
      id: (await state.loadInstallation())!.id,
    };
    const cases = [
      [
        created,
        "createNamespace",
        "POST",
        201,
        principal.id,
        "success",
        true,
        installationResource,
      ],
      [
        read,
        "getNamespace",
        "GET",
        200,
        principal.id,
        "success",
        true,
        { kind: "namespace", id: namespace.id, namespaceId: namespace.id },
      ],
      [
        head,
        "getNamespace",
        "HEAD",
        200,
        principal.id,
        "success",
        true,
        { kind: "namespace", id: namespace.id, namespaceId: namespace.id },
      ],
      [
        invalid,
        "createNamespace",
        "POST",
        400,
        "unresolved",
        "failure",
        false,
        installationResource,
      ],
      [refused, "listNamespaces", "GET", 401, "unresolved", "denied", false, installationResource],
      [
        agentRead,
        "getAgent",
        "GET",
        200,
        principal.id,
        "success",
        true,
        { kind: "agent", id: agent.id, namespaceId: agentNamespace.id },
      ],
      [wrongScope, "getAgent", "GET", 404, principal.id, "failure", true, installationResource],
      [denied, "deleteAgent", "DELETE", 403, principal.id, "denied", true, installationResource],
      [key, "createServiceKey", "POST", 201, principal.id, "success", true, installationResource],
      [
        revoke,
        "revokeServiceKey",
        "DELETE",
        200,
        principal.id,
        "success",
        true,
        installationResource,
      ],
    ] as const;
    const separatelyAudited = new Set([
      "completeGoogleSignIn",
      "completeOidcSignIn",
      "completeNamedOidcSignIn",
      "getAgentDeploymentRuntimeLogs",
    ]);
    const inventory = new Map<string, { operationId: string; method: string; audited: boolean }>();
    const api = app.swagger();
    assert.ok(api.paths);
    for (const [template, path] of Object.entries(api.paths)) {
      for (const verb of [
        "get",
        "post",
        "patch",
        "put",
        "delete",
        "head",
        "options",
        "trace",
      ] as const) {
        const op = path?.[verb];
        if (!op) {
          continue;
        }
        assert.ok(op.operationId);
        const method = verb.toUpperCase() as Uppercase<typeof verb>;
        const response = await app.inject({
          method,
          url: template.replace(/\{[^}]+\}/g, "unresolved"),
          headers: { host: "127.0.0.1", "content-length": "99999999" },
        });
        assert.equal(response.statusCode, 413, op.operationId);
        inventory.set(String(response.headers["x-request-id"]), {
          operationId: op.operationId,
          method,
          audited: !separatelyAudited.delete(op.operationId),
        });
      }
    }
    assert.deepEqual([...separatelyAudited], []);
    await waitUntil(
      "the route results to reach PostgreSQL",
      async () => {
        const ids = [...inventory].filter(([, v]) => v.audited).map(([id]) => id);
        const result = await pool.query(
          `SELECT count(*)::integer AS count FROM occ.audit_events WHERE action=$1 AND details->'__occAuditMetadata'->>'requestId'=ANY($2::text[])`,
          [resultAction, ids],
        );
        return result.rows[0].count === ids.length;
      },
      { timeoutMs: 20000 },
    );
    const records = await state.transact((unit) => unit.audit.list());
    for (const [
      response,
      operationId,
      method,
      status,
      actor,
      outcome,
      admitted,
      resource,
    ] of cases) {
      assert.equal(response.statusCode, status, response.body);
      const rows = records.filter(
        (e) => e.requestId === response.headers["x-request-id"] && e.kind === "api_request",
      );
      assert.deepEqual(
        rows.map((e) => e.action).sort(),
        admitted ? [admittedAction, resultAction] : [resultAction],
        operationId,
      );
      const result = rows.find((e) => e.action === resultAction)!;
      assert.equal(result.actorId, actor);
      assert.equal(result.outcome, outcome);
      assert.deepEqual(result.resource, resource);
      assert.deepEqual(result.details, { operationId, method, statusCode: status });
    }
    for (const [id, entry] of inventory) {
      const rows = records.filter((e) => e.requestId === id && e.kind === "api_request");
      assert.equal(rows.length, entry.audited ? 1 : 0, entry.operationId);
      if (entry.audited) {
        assert.deepEqual(rows[0]!.details, {
          operationId: entry.operationId,
          method: entry.method,
          statusCode: 413,
        });
      }
    }
    assert.ok(
      records.some(
        (e) => e.requestId === denied.headers["x-request-id"] && e.kind === "authorization_denial",
      ),
    );
    assert.ok(!JSON.stringify(records).includes(key.json().data.key));
  },
);

test(
  "PostgreSQL records every Gateway extension and one authorized deployment for large manifests",
  postgresRequestAudit,
  async (t) => {
    apiRequestAuditMigrationUrl();
    const { pool, controller, principal, inject, state, computeDriver } =
      await createPostgresAgentApp(t, {
        label: "platform-audit",
        authSecret,
        requestAudit: true,
      });
    const directory = mkdtempSync(join(tmpdir(), "platform-audit-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const source = "export default function register() {}";
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    // A valid DNS label which audit redaction would otherwise replace with [REDACTED].
    const sensitiveId = ["sk", "synthetic"].join("-");
    const expected: { registrationId: string; id: string; sha256: string }[] = [];
    const platformDrivers = ["east", "west", "north"];
    const long = Array.from({ length: 32 }, (_, i) => `registration-${i}-`.padEnd(63, "x"));
    const drivers = [...platformDrivers, ...long].map((registrationId) => {
      const manifestPath = join(directory, registrationId);
      const extensions = Array.from({ length: 32 }, (_, index) => {
        const id = !expected.length
          ? sensitiveId
          : platformDrivers.includes(registrationId)
            ? `${registrationId}-${index}`
            : `extension-${expected.length}-`.padEnd(63, "x");
        const inline = `${source} // ${id}`;
        expected.push({
          registrationId,
          id: id === sensitiveId ? `sha256:${digest(JSON.stringify(id))}` : id,
          sha256: digest(inline),
        });
        return { id, inline };
      });
      writeFileSync(manifestPath, JSON.stringify({ version: 1, gateway: { extensions } }), {
        mode: 0o600,
      });
      return new KubernetesManifestPlatformDriver({ id: registrationId, manifestPath });
    });
    controller.installPlatformDrivers(drivers);
    const created = await inject("POST", "/namespaces", { name: "Gateway audit " + randomUUID() });
    assert.equal(created.statusCode, 201, created.body);
    const namespaceId = created.json().data.id;
    await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
    const { driver } = workspaceSetupFixture(
      false,
      true,
      undefined,
      {},
      {
        lookupGatewayExtension: (registrationId: string, id: string, digest: string) =>
          drivers.find((d) => d.id === registrationId)?.lookupGatewayExtension(id, digest),
      },
      { namespaceId },
    );
    // Use the fixture's runtime credentials and real Kubernetes Platform admission.
    const compute = {
      ...computeDriver,
      id: "platform-audit",
      admitPlatform: driver.admitPlatform.bind(driver),
      validatePlatform: driver.validatePlatform.bind(driver),
    };
    controller.registerDriver(compute);
    controller.selectDriver("compute", compute.id);
    const configuration = await controller.createConfiguration(principal.id, {
      namespaceId,
      kind: "agent",
      values: createHarnessConfiguration("codex", "gpt-4.1"),
    });
    const agent = await controller.createAgent(principal.id, {
      namespaceId,
      name: "Reporting",
      configurationId: configuration.id,
      executionMode: "dedicated",
      harnessAuth: { method: "runtime" },
      platformDrivers,
    });
    const path = `/namespaces/${namespaceId}/agents/${agent.id}`;
    const role = await controller.createIAMRole(principal.id, {
      namespaceId,
      permissions: [{ resourceKind: "agent", action: "deploy" }],
    });
    const groups = Array.from({ length: 60 }, () => "grp_" + randomUUID());
    for (const { first, selected } of [
      { first: true, selected: platformDrivers },
      { selected: platformDrivers },
      { selected: ["east"] },
      { selected: long },
    ]) {
      const descriptors = expected.filter(({ registrationId }) =>
        selected.includes(registrationId),
      );
      if (selected === long) {
        // Each grant adds a Group and binding ID to deploy authorization evidence.
        await pool.query(
          `WITH groups AS (
             INSERT INTO occ.iam_groups(id, name, namespace_id)
             SELECT id, id, $1 FROM unnest($2::text[]) AS id RETURNING id
           ), members AS (
             INSERT INTO occ.iam_group_memberships(group_id, principal_id, namespace_id)
             SELECT id, $3, $1 FROM groups RETURNING group_id
           )
           INSERT INTO occ.iam_access_bindings(id, group_subject_id, role_id, namespace_id, resource_kind, resource_id)
           SELECT 'bnd_' || gen_random_uuid(), group_id, $4, $1, 'agent', $5 FROM members`,
          [namespaceId, groups, principal.id, role.id, agent.id],
        );
      }
      if (selected !== platformDrivers) {
        await controller.updateAgent(principal.id, {
          namespaceId,
          agentId: agent.id,
          platformDrivers: selected,
        });
      }
      const response = first
        ? await inject("POST", path + "/deploy-first", {
            key: "reports",
            expectedConfigurationId: configuration.id,
            expectedGeneration: 1,
            expectedPlatformDrivers: platformDrivers,
            development: true,
          })
        : await inject("POST", path + "/deploy", { development: true });
      assert.equal(response.statusCode, 202, response.body);
      const { data, meta } = response.json();
      const revision = first ? data.revisionId : data.id;
      await waitUntil(
        "Gateway extension audit delivery",
        () => state.auditDelivery.health().queuedEvents === 0,
      );
      assert.equal(state.auditDelivery.health().lostEvents, 0);
      const { rows } = await pool.query(
        `SELECT id, actor_id, action, details, octet_length(row_to_json(a)::text) AS bytes
           FROM occ.audit_events a WHERE resource_kind='agent_revision' AND resource_id=$1
           AND kind='mutation' AND outcome='success' ORDER BY (details->>'batchIndex')::int`,
        [revision],
      );
      const deployments = rows.filter((r) => r.action === "openclaw.agents.deploy");
      assert.equal(deployments.length, 1);
      const [deployment] = deployments;
      const batches = rows.filter((r) => r.action === "openclaw.agents.platform.extensions");
      assert.equal(deployment.details.iamEvidence.identityId, principal.id);
      if (selected === long) {
        assert.equal(deployment.details.platformDriverCount, selected.length);
        assert.deepEqual(batches[0].details.platformDrivers, selected);
        assert.deepEqual(deployment.details.iamEvidence.groupIds, groups.slice().sort());
        assert.ok(deployment.details.iamEvidence.roleIds.includes(role.id));
        assert.ok(deployment.details.iamEvidence.bindingIds.length >= groups.length);
        assert.equal(descriptors.length, 1024);
      } else {
        assert.deepEqual(deployment.details.platformDrivers, selected);
      }
      for (const row of rows) {
        assert.ok(row.bytes <= 8192);
        assert.equal(row.actor_id, principal.id);
        const metadata = row.details.__occAuditMetadata;
        assert.equal(metadata.requestId, meta.requestId);
        assert.equal(metadata.authorization.action, "deploy");
        assert.equal(metadata.authorization.resource.id, agent.id);
        assert.equal(metadata.authorization.principalId, principal.id);
        assert.ok(!JSON.stringify(row.details).includes(source));
        assert.deepEqual(
          metadata.authorization,
          deployment.details.__occAuditMetadata.authorization,
        );
      }
      if (selected.length === 1) {
        assert.equal(batches.length, 0);
        assert.deepEqual(deployment.details.gatewayExtensions, descriptors);
        continue;
      }
      assert.ok(batches.length > 1);
      assert.equal(deployment.details.gatewayExtensionCount, descriptors.length);
      for (const [index, batch] of batches.entries()) {
        assert.equal(batch.details.iamEvidence, undefined);
        assert.equal(batch.details.deploymentEventId, deployment.id);
        assert.equal(batch.details.batchIndex, index);
        assert.equal(batch.details.batchCount, batches.length);
      }
      assert.deepEqual(
        batches.flatMap((row) => row.details.gatewayExtensions),
        descriptors,
      );
    }
  },
);

test(
  "PostgreSQL retains the mutation and result audit when an admitted client disconnects",
  postgresRequestAudit,
  checkShutdownAfterDisconnect,
);

async function checkShutdownAfterDisconnect(t: TestContext) {
  const migrationUrl = apiRequestAuditMigrationUrl();
  const logs: unknown[] = [];
  const fixture = await createPostgresAgentApp(t, {
    label: "api-audit-disconnect",
    authSecret,
    requestAudit: true,
    appOptions: {
      logger: createOccLogger({
        component: "occ-api-request-audit-test",
        destination: jsonLineDestination(logs),
      }),
    },
  });
  const { pool, state, principal } = fixture;
  const session = await signInToControllerApp(fixture.app, fixture.adminAccount);
  const replacement = await fixture.app.listen({ host: "127.0.0.1", port: 0 });

  async function checkDisconnect(expectResult: boolean) {
    const lossesBefore = state.auditDelivery.health().lostEvents;
    logs.length = 0;
    const app = fixture.createApp();
    const drainEvents = () =>
      logs
        .map(requireLogRecord)
        .filter(
          ({ event }) =>
            event === "http.audit_drain_started" || event === "http.audit_drain_finished",
        );
    const requestStarted = callbackGate<string>("the live Namespace request", 5_000);
    const responseClosed = callbackGate<boolean>("the server-side disconnect", 5_000);
    app.addHook("onRequest", async (request, reply) => {
      if (request.method === "POST" && request.url === "/namespaces") {
        reply.raw.once("close", () => responseClosed.resolve(reply.raw.writableEnded));
        requestStarted.resolve(request.id);
      }
    });
    const endpoint = await app.listen({ host: "127.0.0.1", port: 0 });
    const path = `${endpoint}/namespaces`;
    const name = `Created after disconnect ${randomUUID()}`;
    const forRequest = async (requestId: string) =>
      (await state.transact((unit) => unit.audit.list())).filter(
        (event) => event.requestId === requestId,
      );

    const { shutdown } = await withPool(migrationUrl, async (migrator) => {
      const locker = await migrator.connect();
      try {
        await locker.query("BEGIN");
        await locker.query("SET LOCAL lock_timeout = '5s'");
        await locker.query("SET LOCAL idle_in_transaction_session_timeout = '20s'");
        // Block the Namespace write after admission while leaving ledger and Namespace reads open.
        await locker.query("LOCK TABLE occ.namespaces IN SHARE MODE");
        const {
          rows: [holder],
        } = await locker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        assert.ok(holder);
        const disconnect = new AbortController();
        const response = fetch(path, {
          method: "POST",
          headers: authenticatedHeaders(session, { "content-type": "application/json" }),
          body: JSON.stringify({ name }),
          signal: AbortSignal.any([disconnect.signal, t.signal]),
        });
        void response.catch(() => {});
        try {
          const id = await requestStarted.reached();
          await waitForLockWaiter(pool, holder.pid, "the admitted Namespace write", {
            timeoutMs: 5_000,
          });
          const admitted = await waitFor(
            "the healthy writer to save the admission observation",
            async () => {
              const found = await forRequest(id);
              return found.some(({ action }) => action === admittedAction) ? found : undefined;
            },
          );
          assert.deepEqual(
            admitted.map(({ action, actorId }) => ({ action, actorId })),
            [{ action: admittedAction, actorId: principal.id }],
          );
          disconnect.abort();
          await assert.rejects(within(response, "aborting the live client request", 5_000), {
            name: "AbortError",
          });
          assert.equal(await responseClosed.reached(), false, "response ended before disconnect");
          assert.deepEqual(await forRequest(id), admitted);
          assert.equal(
            (await pool.query("SELECT id FROM occ.namespaces WHERE name = $1", [name])).rowCount,
            0,
          );
          // Close the listener while the handler still needs PostgreSQL. Read from the
          // independent fixture as soon as shutdown finishes, without polling for a late audit.
          const shutdown = app.close().then(() => forRequest(id));
          void shutdown.catch(() => {});
          const start = await waitFor(
            "the API to drain the disconnected write",
            () => drainEvents()[0],
            { timeoutMs: 5_000 },
          );
          assert.equal(start.event, "http.audit_drain_started");
          assert.equal(start.pending, 1);
          assert.equal(start.operationId, "createNamespace");
          assert.equal(start.requestId, id);
          assert.equal(drainEvents().length, 1);
          return { shutdown };
        } finally {
          disconnect.abort();
        }
      } finally {
        await locker.query("ROLLBACK").finally(() => locker.release());
      }
    });

    await within(shutdown, "draining the disconnected request", 5_000);
    let records: Awaited<ReturnType<typeof forRequest>>;
    const events = drainEvents();
    assert.equal(events.length, 2);
    const end = events[1]!;
    assert.equal(end.event, "http.audit_drain_finished");
    assert.ok(typeof end.durationMs === "number" && end.durationMs >= 0);
    assert.ok(!JSON.stringify(events).includes(name));
    const mutationAction = "openclaw.namespaces.create";
    assert.equal(
      end.outcome,
      "queued",
      "shutdown cannot claim that an asynchronous write was saved",
    );
    const requestId = String(events[0]!.requestId);
    if (expectResult) {
      records = await waitFor(
        "the healthy writer to save both the change and selected result",
        async () => {
          const found = await forRequest(requestId);
          return found.some(({ action }) => action === mutationAction) &&
            found.some(({ action }) => action === resultAction)
            ? found
            : undefined;
        },
      );
      assert.deepEqual(records.map(({ action }) => action).sort(), [
        admittedAction,
        resultAction,
        mutationAction,
      ]);
      const result = records.find(({ action }) => action === resultAction);
      assert.ok(result);
      assert.equal(result.kind, "api_request");
      assert.equal(result.actorId, principal.id);
      assert.equal(result.outcome, "success");
      assert.deepEqual(result.details, {
        operationId: "createNamespace",
        method: "POST",
        statusCode: 201,
      });
    } else {
      await waitUntil(
        "independent health to report the exhausted result delivery",
        () => state.auditDelivery.health().lostEvents > lossesBefore,
      );
      records = await forRequest(requestId);
      assert.deepEqual(records.map(({ action }) => action).sort(), [
        admittedAction,
        mutationAction,
      ]);
    }

    const read = await fetch(`${replacement}/namespaces`, {
      headers: authenticatedHeaders(session),
      signal: AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]),
    });
    const fixtureResponse = createFixtureResponse(app.getSchemas());
    const namespaces = fixtureResponse(
      { status: read.status, body: await read.json() },
      200,
      NamespaceListResponse,
      "list Namespaces after disconnect",
    );
    const mutation = records.find(({ action }) => action === mutationAction);
    assert.ok(mutation);
    assert.equal(mutation.kind, "mutation");
    assert.equal(mutation.actorId, principal.id);
    assert.equal(mutation.outcome, "success");
    assert.deepEqual(
      namespaces.data.filter((namespace) => namespace.name === name).map(({ id }) => id),
      [mutation.resource.id],
    );
  }

  await checkDisconnect(true);
  await withPool(migrationUrl, (migrator) =>
    withRejectedAuditRows(
      migrator,
      "action <> 'openclaw.api.request.result' OR details->>'operationId' <> 'createNamespace'",
      () => checkDisconnect(false),
    ),
  );
}

test(
  "Milestone 4 permits authorized work while the PostgreSQL audit writer is unavailable",
  postgresRequestAudit,
  async (t) => {
    const migrationUrl = apiRequestAuditMigrationUrl();
    const { app, pool, state, inject } = await createPostgresAgentApp(t, {
      label: "async-audit",
      authSecret,
      requestAudit: true,
      stateOptions: {
        auditWriteTimeoutMs: 100,
        auditDelivery: { maxEvents: 16, maxAttempts: 2, retryDelayMs: 25 },
      },
    });
    await withPool(migrationUrl, async (migrator) => {
      await withRejectedAuditRows(migrator, "false", async () => {
        const name = `Audit outage ${randomUUID()}`;
        const created = await inject("POST", "/namespaces", { name });
        assert.equal(created.statusCode, 201, created.body);
        const id = created.json().data.id;
        const saved = await pool.query("SELECT id FROM occ.namespaces WHERE id = $1", [id]);
        assert.equal(saved.rowCount, 1, "the business mutation committed despite audit failure");
        const denied = await app.inject({
          method: "GET",
          url: "/namespaces",
          headers: { host: "127.0.0.1" },
        });
        assert.equal(denied.statusCode, 401, denied.body);
        await waitUntil(
          "the independent audit health to report writer failure",
          () => state.auditDelivery.health().failedDeliveries > 0,
        );
      });
    });
  },
);

test(
  "an audit outage permits exact-grant evidence reads and denies a signed-in caller without that grant",
  postgresRequestAudit,
  async (t) => {
    const migrationUrl = apiRequestAuditMigrationUrl();
    const { pool, state, principal, inject, deployAgent, computeDriver } =
      await createPostgresAgentApp(t, {
        label: "audit-read-outage",
        authSecret,
        requestAudit: true,
        appOptions: {
          agentAuditCursorSecret: authSecret,
          agentRuntimeLogs: { enabled: true, cursorSecret: authSecret },
        },
        stateOptions: { auditDelivery: { retryDelayMs: 25, maxAttempts: 2 } },
      });
    const first = await deployAgent("Evidence outage permitted");
    const second = await deployAgent("Evidence outage denied");
    const path = (entry: typeof first) =>
      `/namespaces/${entry.namespace.id}/agents/${entry.agent.id}/audit-events`;
    const role = await inject("POST", `/namespaces/${first.namespace.id}/iam/roles`, {
      permissions: [{ action: "read_audit", resourceKind: "agent" }],
    });
    assert.equal(role.statusCode, 201, role.body);
    const grant = await inject("POST", `/namespaces/${first.namespace.id}/iam/access-bindings`, {
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: role.json().data.id,
      resourceKind: "agent",
      resourceId: first.agent.id,
    });
    assert.equal(grant.statusCode, 201, grant.body);
    const agentRead = await inject(
      "GET",
      `/namespaces/${first.namespace.id}/agents/${first.agent.id}`,
    );
    assert.equal(agentRead.statusCode, 200);
    await waitUntil(
      "an existing Agent event to reach the healthy writer",
      async () =>
        (
          await pool.query(
            `SELECT 1 FROM occ.audit_events WHERE resource_id=$1 AND action='openclaw.api.request.result' LIMIT 1`,
            [first.agent.id],
          )
        ).rowCount === 1,
    );
    await t.test(
      "a locked ledger cannot block permitted logs or expose restricted logs",
      async () => {
        const logs = (entry: typeof first) =>
          `/namespaces/${entry.namespace.id}/agents/${entry.agent.id}/deployments/${entry.revision.id}/runtime/logs?source=gateway`;
        const sample = "fixture runtime log line";
        computeDriver.state.lines = [{ time: "2026-09-30T12:00:01.000000001Z", raw: sample }];
        const reads = () =>
          computeDriver.calls.filter(({ operation }) => operation === "read").length;
        await pool.query(
          `INSERT INTO occ.iam_restrictions (id,namespace_id,action,resource_kind,resource_id,effect)
         VALUES ($1,$2,'read_logs','agent',$3,'deny')`,
          [`restriction-${randomUUID()}`, second.namespace.id, second.agent.id],
        );
        const before = reads();
        await waitUntil(
          "earlier observations committed",
          () => state.auditDelivery.health().queuedEvents === 0,
        );
        await withPool(migrationUrl, async (migrator: Pool) => {
          const locker = await migrator.connect();
          try {
            await locker.query("BEGIN");
            await locker.query("LOCK TABLE occ.audit_events IN SHARE MODE");
            const pid = (await locker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
            const [allowed, denied] = await within(
              Promise.all([inject("GET", logs(first)), inject("GET", logs(second))]),
              "both log reads completed under lock",
            );
            assert.equal(allowed.statusCode, 200, allowed.body);
            assert.equal(allowed.body.includes(sample), true);
            assert.equal(denied.statusCode, 403, denied.body);
            assert.equal(denied.body.includes(sample), false);
            assert.equal(reads(), before + 1);
            await waitForLockWaiter(pool, pid, "audit writer waiting for the ledger lock", {
              queryLike: "INSERT INTO occ.audit_events%",
            });
          } finally {
            try {
              await locker.query("ROLLBACK");
            } finally {
              locker.release();
            }
          }
        });
        const observed = await waitFor("permitted and denied log observations", async () => {
          const { rows } = await pool.query(
            `SELECT resource_id, outcome FROM occ.audit_events WHERE action='openclaw.agents.runtime_logs.view'
           AND resource_id IN ($1,$2) ORDER BY outcome`,
            [first.agent.id, second.agent.id],
          );
          return rows.length >= 2 ? rows : undefined;
        });
        assert.deepEqual(observed, [
          { resource_id: second.agent.id, outcome: "denied" },
          { resource_id: first.agent.id, outcome: "success" },
        ]);
        assert.equal(reads(), before + 1);
      },
    );
    const failuresBefore = state.auditDelivery.health().failedDeliveries;
    await withPool(migrationUrl, (migrator) =>
      withRejectedAuditRows(migrator, "false", async () => {
        const permitted = await inject("GET", path(first));
        assert.equal(permitted.statusCode, 200, permitted.body);
        assert.ok(permitted.json().data.events.length > 0);
        const denied = await inject("GET", path(second));
        assert.equal(denied.statusCode, 403, denied.body);
        await waitUntil(
          "the separate writer to fail while disclosure proceeds",
          () => state.auditDelivery.health().failedDeliveries > failuresBefore,
        );
      }),
    );
  },
);

test(
  "a lost checked-out audit connection leaves the API serving permitted requests",
  postgresRequestAudit,
  async (context) => {
    const migrationUrl = apiRequestAuditMigrationUrl();
    const applicationName = `audit-writer-${randomUUID()}`;
    const auditPool = new pg.Pool({
      connectionString: databaseUrl,
      max: 1,
      application_name: applicationName,
    });
    const { inject, pool, state } = await createPostgresAgentApp(context, {
      label: "audit-transport",
      authSecret,
      requestAudit: true,
      stateOptions: { auditPool, auditDelivery: { retryDelayMs: 20 } },
    });
    context.after(async () => {
      await state.auditDelivery.close();
      await auditPool.end();
    });
    await withPool(migrationUrl, async (migrator: Pool) => {
      const lock = await migrator.connect();
      try {
        await lock.query("BEGIN");
        await lock.query("LOCK TABLE occ.audit_events IN ACCESS EXCLUSIVE MODE");
        const first = await inject("POST", "/namespaces", {
          name: `transport-first-${randomUUID()}`,
        });
        assert.equal(first.statusCode, 201, first.body);
        const pid = await waitFor(
          "the checked-out audit writer to wait on the ledger",
          async () => {
            const found = await pool.query(
              "SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
              [applicationName],
            );
            return found.rows[0]?.pid;
          },
        );
        assert.equal(
          (await pool.query("SELECT pg_terminate_backend($1) AS terminated", [pid])).rows[0]
            .terminated,
          true,
        );
        const second = await inject("POST", "/namespaces", {
          name: `transport-second-${randomUUID()}`,
        });
        assert.equal(second.statusCode, 201, second.body);
        await waitUntil(
          "the audit writer error to reach independent health",
          () => state.auditDelivery.health().failedDeliveries > 0,
        );
      } finally {
        await lock.query("ROLLBACK").catch(() => {});
        lock.release();
      }
    });
  },
);

test(
  "PostgreSQL audit shutdown expires a blocked writer without waiting for the ledger lock",
  postgresRequestAudit,
  async (context) => {
    const migrationUrl = apiRequestAuditMigrationUrl();
    const fixture = await createPostgresAgentApp(context, { label: "audit-shutdown", authSecret });
    const { PostgresPlatformState } = await import("../../packages/occ/src/index.ts");
    const applicationName = `audit-shutdown-${randomUUID()}`;
    const businessPool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    const auditPool = new pg.Pool({
      connectionString: databaseUrl,
      max: 1,
      application_name: applicationName,
    });
    const state = new PostgresPlatformState(businessPool, { auditPool });
    const installation = await state.loadInstallation();
    assert.ok(installation);
    let closed = false;
    context.after(async () => {
      if (!closed) {
        await state.close();
      }
    });
    await withPool(migrationUrl, async (migrator: Pool) => {
      const holder = await migrator.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE occ.audit_events IN SHARE MODE");
        await state.auditSink.append({
          id: `aud_${randomUUID()}`,
          installationId: installation.id,
          occurredAt: new Date().toISOString(),
          kind: "mutation",
          actorId: "unresolved",
          action: "agent.shutdown_test",
          resource: { kind: "installation", id: installation.id },
          outcome: "success",
        });
        await waitFor(
          "blocked PostgreSQL audit writer",
          async () =>
            (
              await fixture.pool.query(
                "SELECT pid FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'",
                [applicationName],
              )
            ).rows[0]?.pid,
        );
        const started = performance.now();
        await state.close();
        closed = true;
        assert.ok(performance.now() - started < 1_500, "audit shutdown exceeded its deadline");
        assert.equal(state.auditDelivery.health().unconfirmedEvents, 1);
        assert.equal(state.auditDelivery.health().queuedEvents, 0);
        await waitUntil(
          "writer connection removed after abort",
          async () =>
            (
              await fixture.pool.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1", [
                applicationName,
              ])
            ).rowCount === 0,
        );
      } finally {
        await holder.query("ROLLBACK");
        holder.release();
      }
    });
  },
);

test(
  "protected writes reserve capacity once across lost replies, competing writers and concurrent expiry",
  postgresRequestAudit,
  async (t) => {
    const migrationUrl = apiRequestAuditMigrationUrl();
    assert.ok(databaseUrl);
    const { PostgresPlatformState } = await import("../../packages/occ/src/index.ts");
    const { pool, state, principal, deployAgent, inject } = await createPostgresAgentApp(t, {
      label: "audit-content-race",
      authSecret,
    });
    const { agent, namespace } = await deployAgent("Protected content race");
    const installation = await state.loadInstallation();
    assert.ok(installation);
    const scope = { installationId: installation.id, namespaceId: namespace.id, agentId: agent.id };
    const version = randomUUID();
    const cipher = auditContentCipher(authSecret);
    const itemBytes = 128;
    const encryptedBytes = itemBytes + 28;
    const policy = {
      version,
      enabled: true,
      contentRetentionDays: 1,
      maxItemBytes: itemBytes,
      capacityBytes: 2 * encryptedBytes,
    };
    await pool.query(
      `INSERT INTO occ.installation_audit_capture_policy
       (installation_id,version,enabled,allow_namespace_override,allow_audit_deletion,content_retention_days,max_item_bytes,capacity_bytes,updated_by)
       VALUES($1,$2,true,false,false,1,$3,$4,$5)`,
      [installation.id, version, itemBytes, policy.capacityBytes, principal.id],
    );
    const proxy = await commitAckProxy(databaseUrl);
    const faulted = new PostgresPlatformState(
      new pg.Pool({ connectionString: proxy.url, max: 1 }),
      { auditDelivery: { retryDelayMs: 5 } },
    );
    const second = new PostgresPlatformState(
      new pg.Pool({ connectionString: databaseUrl, max: 1 }),
    );
    const writers = [faulted, second];
    const send = (writer: typeof faulted) => {
      const eventId = `aud_${randomUUID()}`;
      const item = cipher.protect(
        { ...scope, eventId },
        "message_input",
        "x".repeat(itemBytes),
        policy,
      );
      assert.ok(item.payload);
      writer.observeProtectedAudit(
        {
          id: eventId,
          installationId: installation.id,
          namespaceId: namespace.id,
          actorId: principal.id,
          action: "agent.message.received",
          kind: "runtime_activity",
          occurredAt: new Date().toISOString(),
          resource: { kind: "agent", namespaceId: namespace.id, id: agent.id },
          outcome: "success",
          content: [item.descriptor],
        },
        [item.payload],
      );
      return eventId;
    };
    const settle = () =>
      waitUntil("both protected writers idle", () =>
        writers.every((writer) => writer.auditDelivery.health().queuedEvents === 0),
      );
    const used = async () =>
      (
        await pool.query(
          "SELECT used_bytes::int FROM occ.audit_content_usage WHERE installation_id=$1",
          [installation.id],
        )
      ).rows[0]?.used_bytes;
    try {
      // First reserve half the budget. PostgreSQL commits but the writer misses the reply.
      proxy.arm();
      const replayed = send(faulted);
      await settle();
      assert.equal(proxy.observedCommit, true);
      assert.ok(proxy.commits >= 2, "the writer retried the acknowledged-by-server transaction");
      assert.equal(await used(), encryptedBytes);
      assert.equal(faulted.auditDelivery.health().lostContentItems, 0);

      await withPool(migrationUrl, async (migrator: Pool) => {
        async function withUsageLock(run: (holder: number) => Promise<void>) {
          const lock = await migrator.connect();
          try {
            await lock.query("BEGIN");
            await lock.query("LOCK TABLE occ.audit_content_usage IN SHARE MODE");
            const pid = (await lock.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
            await run(pid);
          } finally {
            try {
              await lock.query("ROLLBACK");
            } finally {
              lock.release();
            }
          }
        }
        // Bring both inserts to the same quota update before releasing either.
        const ids = [replayed];
        await withUsageLock(async (pid) => {
          ids.push(send(faulted), send(second));
          await waitForLockWaiter(pool, pid, "both protected writers at capacity reservation", {
            count: 2,
            queryLike: "INSERT INTO occ.audit_content_payloads%",
          });
          assert.equal(
            (await within(inject("GET", "/installation"), "read during quota contention"))
              .statusCode,
            200,
          );
        });
        await settle();
        const records = await pool.query(
          `SELECT e.id, d.original_status, p.stored_bytes
            FROM occ.audit_events e JOIN occ.audit_content_descriptors d ON d.event_id=e.id
            LEFT JOIN occ.audit_content_payloads p USING (ref) WHERE e.id=ANY($1::text[])`,
          [ids],
        );
        assert.equal(records.rows.length, 3);
        assert.equal(records.rows.find(({ id }) => id === replayed)?.original_status, "captured");
        assert.deepEqual(records.rows.map(({ original_status }) => original_status).sort(), [
          "captured",
          "captured",
          "unavailable",
        ]);
        assert.equal(await used(), policy.capacityBytes);
        assert.equal(
          records.rows.reduce((sum, row) => sum + (row.stored_bytes ?? 0), 0),
          policy.capacityBytes,
        );
        const outcomes = writers.map((writer) => writer.auditDelivery.health());
        assert.equal(
          outcomes.reduce((sum, h) => sum + h.lostContentItems, 0),
          1,
        );
        assert.ok(outcomes.every((h) => h.lostEvents === 0 && h.unconfirmedEvents === 0));
        // Lose the confirmation of a quota rejection. The accepted metadata
        // and unavailable descriptor must survive, with exactly one content loss.
        const lostReply = await commitAckProxy(databaseUrl!);
        const full = new PostgresPlatformState(
          new pg.Pool({ connectionString: lostReply.url, max: 1 }),
          { auditDelivery: { retryDelayMs: 5 } },
        );
        try {
          lostReply.arm();
          const rejected = send(full);
          await waitUntil(
            "reconciliation of the quota rejection",
            () => full.auditDelivery.health().queuedEvents === 0,
          );
          assert.ok(lostReply.observedCommit && lostReply.commits >= 2);
          const disposition = await pool.query(
            "SELECT ref,original_status FROM occ.audit_content_descriptors WHERE event_id=$1",
            [rejected],
          );
          assert.deepEqual(disposition.rows, [{ ref: null, original_status: "unavailable" }]);
          assert.equal(await used(), policy.capacityBytes);
          const health = full.auditDelivery.health();
          assert.equal(health.lostEvents, 0);
          assert.equal(health.unconfirmedEvents, 0);
          assert.equal(health.lostContentItems, 1);
        } finally {
          try {
            await full.close();
          } finally {
            await lostReply.close();
          }
        }

        // Move only these fixture items beyond their expiry boundary.
        await migrator.query(
          `UPDATE occ.audit_content_descriptors SET expires_at=now()-interval '1 second'
          WHERE event_id=ANY($1::text[]) AND ref IS NOT NULL`,
          [ids],
        );
        const expire = async () =>
          (await pool.query("SELECT occ.expire_audit_content(1) AS n")).rows[0]?.n;
        // Both jobs must have selected a different expired item before either can release bytes.
        const removals: Promise<number>[] = [];
        try {
          await withUsageLock(async (pid) => {
            removals.push(expire(), expire());
            await Promise.race([
              waitForLockWaiter(pool, pid, "both expiry jobs at capacity release", {
                count: 2,
                queryLike: "SELECT occ.expire_audit_content%",
              }),
              Promise.race(removals).then(() =>
                assert.fail("expiry finished before the usage lock was released"),
              ),
            ]);
          });
          assert.deepEqual(await Promise.all(removals), [1, 1]);
        } finally {
          await Promise.allSettled(removals);
        }
        assert.equal(await expire(), 0);
        assert.equal(await used(), 0);
        const retained = await pool.query(
          `SELECT d.removal_reason FROM occ.audit_events e JOIN occ.audit_content_descriptors d ON d.event_id=e.id
           WHERE e.id=ANY($1::text[]) AND d.removed_at IS NOT NULL`,
          [ids],
        );
        assert.deepEqual(retained.rows, [
          { removal_reason: "expired" },
          { removal_reason: "expired" },
        ]);
      });
    } finally {
      try {
        await Promise.all(writers.map((writer) => writer.close()));
      } finally {
        await proxy.close();
      }
    }
  },
);

test(
  "policy changes after a lost COMMIT reply preserve the original disabled descriptor",
  postgresRequestAudit,
  async (t) => {
    apiRequestAuditMigrationUrl();
    assert.ok(databaseUrl);
    const { PostgresPlatformState } = await import("../../packages/occ/src/index.ts");
    const { pool, principal, controller, deployAgent, inject } = await createPostgresAgentApp(t, {
      label: "policy-replay",
      authSecret,
      appOptions: { agentAuditCursorSecret: authSecret },
    });
    const { agent, namespace } = await deployAgent("Policy replay");
    const url = "/installation/audit-capture-policy";
    const switches = { allowNamespaceOverride: false, allowAuditDeletion: false };
    const off = await inject("PUT", url, { ...switches, enabled: false });
    assert.equal(off.statusCode, 200);
    const version = off.json().data.version;
    const id = `aud_${randomUUID()}`;
    const proxy = await commitAckProxy(databaseUrl);
    const saved = async () =>
      (
        await pool.query(
          "SELECT original_status,policy_version,ref FROM occ.audit_content_descriptors WHERE event_id=$1",
          [id],
        )
      ).rows;
    const expected = [{ original_status: "disabled", policy_version: version, ref: null }];
    let changed = false;
    const writer = new PostgresPlatformState(
      new pg.Pool({
        connectionString: proxy.url,
        max: 1,
        // pg awaits this hook on reconnect. Flip the real policy after Postgres commits,
        // before the delivery retry acquires its connection.
        async onConnect() {
          if (!proxy.observedCommit || changed) {
            return;
          }
          assert.deepEqual(await saved(), expected);
          const enabled = await inject("PUT", url, {
            ...switches,
            enabled: true,
            maxItemBytes: 1024,
            capacityBytes: 8192,
            contentRetentionDays: 1,
          });
          assert.equal(enabled.statusCode, 200);
          assert.notEqual(enabled.json().data.version, version);
          changed = true;
        },
      }),
      { auditDelivery: { retryDelayMs: 5 } },
    );
    try {
      proxy.arm();
      writer.observeProtectedAudit(
        {
          id,
          installationId: controller.installation.id,
          namespaceId: namespace.id,
          actorId: principal.id,
          action: "agent.message.received",
          kind: "runtime_activity",
          occurredAt: new Date().toISOString(),
          resource: { kind: "agent", id: agent.id, namespaceId: namespace.id },
          outcome: "success",
          content: [{ kind: "message_input", status: "disabled", capturePolicyVersion: version }],
        },
        [],
      );
      await waitUntil(
        "retry after the policy change",
        () => writer.auditDelivery.health().queuedEvents === 0,
      );
      assert.ok(proxy.observedCommit && changed);
      assert.deepEqual(await saved(), expected);
      const health = writer.auditDelivery.health();
      assert.equal(health.unconfirmedEvents, 0);
      assert.equal(health.lostEvents, 0);
      assert.equal(health.lostContentItems, 0);
      assert.ok(proxy.commits >= 2);
    } finally {
      try {
        await writer.close();
      } finally {
        await proxy.close();
      }
    }
  },
);
