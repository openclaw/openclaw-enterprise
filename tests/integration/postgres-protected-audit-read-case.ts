import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import pg from "pg";
import type { CheckDisclosure } from "./postgres-agent-audit-disclosure-case.ts";
import { auditContentCipher } from "../../packages/audit/src/index.ts";
import type { AgentAuditPage } from "../../packages/contracts/src/index.ts";
import type { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;

export async function checkProtectedReads(
  t: TestContext,
  fixture: Fixture,
  target: Awaited<ReturnType<Fixture["deployAgent"]>>,
  authSecret: string,
  migrationUrl: string,
  checkDisclosure: CheckDisclosure,
) {
  const { pool, state, controller, inject, principal, app } = fixture;
  const { namespace, agent, revision } = target;
  const installationId = controller.installation.id;
  const version = randomUUID();
  await pool.query(
    "INSERT INTO occ.installation_audit_capture_policy(installation_id,version,enabled,allow_namespace_override,allow_audit_deletion,content_retention_days,max_item_bytes,capacity_bytes,updated_by) VALUES($1,$2,true,false,false,1,1024,4096,$3) ON CONFLICT (installation_id) DO UPDATE SET version=excluded.version,enabled=true,allow_namespace_override=false,allow_audit_deletion=false,content_retention_days=1,max_item_bytes=1024,capacity_bytes=4096,updated_by=excluded.updated_by",
    [installationId, version, principal.id],
  );
  const id = `aud_${randomUUID()}`;
  const scope = { installationId, namespaceId: namespace.id, agentId: agent.id, eventId: id };
  const protectedItem = auditContentCipher(authSecret).protect(
    scope,
    "message_input",
    "private protected message",
    { version, enabled: true, contentRetentionDays: 1, maxItemBytes: 1024, capacityBytes: 4096 },
  );
  assert.ok(protectedItem.payload);
  assert.ok("ref" in protectedItem.descriptor && protectedItem.descriptor.ref);
  const ref = protectedItem.descriptor.ref;
  state.observeProtectedAudit(
    {
      id,
      schemaVersion: 2,
      source: "occ",
      installationId,
      namespaceId: namespace.id,
      occurredAt: new Date().toISOString(),
      kind: "runtime_activity",
      actorId: "unresolved",
      actor: { unresolved: true },
      action: "agent.message.received",
      resource: { kind: "agent", id: agent.id, namespaceId: namespace.id },
      outcome: "success",
      details: {
        agentRevisionId: revision.id,
        observationUnit: "turn",
        provider: "sk-proj-abcdefgh12345678",
        text: "must never enter a metadata response",
      },
      content: [protectedItem.descriptor],
    },
    [protectedItem.payload],
  );
  await waitUntil(
    "the protected observation to arrive",
    async () =>
      (await pool.query("SELECT 1 FROM occ.audit_content_payloads WHERE ref=$1", [ref]))
        .rowCount === 1,
  );
  assert.equal(
    (
      await pool.query("SELECT details ? 'text' AS has_text FROM occ.audit_events WHERE id=$1", [
        id,
      ])
    ).rows[0].has_text,
    false,
    "protected text cannot enter persisted metadata",
  );
  const base = `/namespaces/${namespace.id}/agents/${agent.id}/audit-events`;
  const contentPath = `${base}/${id}/content/${ref}`;
  assert.equal((await app.inject({ method: "GET", url: contentPath })).statusCode, 401);
  assert.equal((await inject("GET", contentPath)).statusCode, 403);
  const iam = `/namespaces/${namespace.id}/iam`;
  const grant = async (action: "read_audit" | "read_audit_content", subject = target) => {
    const iam = `/namespaces/${subject.namespace.id}/iam`;
    const role = await inject("POST", `${iam}/roles`, {
      permissions: [{ action, resourceKind: "agent" }],
    });
    assert.equal(role.statusCode, 201, role.body);
    const binding = await inject("POST", `${iam}/access-bindings`, {
      subjectKind: "identity",
      subjectId: principal.id,
      roleId: role.json().data.id,
      resourceKind: "agent",
      resourceId: subject.agent.id,
    });
    assert.equal(binding.statusCode, 201, binding.body);
    return binding.json().data.id as string;
  };
  const onlyContent = await grant("read_audit_content");
  assert.equal(
    (await inject("GET", contentPath)).statusCode,
    403,
    "a content grant never replaces metadata permission",
  );
  assert.equal((await inject("DELETE", `${iam}/access-bindings/${onlyContent}`)).statusCode, 204);
  await grant("read_audit");
  const page = await inject("GET", `${base}?limit=100&projectionVersion=6`);
  assert.equal(page.statusCode, 200, page.body);
  const row = (page.json().data as AgentAuditPage).events.find((event) => event.id === id);
  assert.equal(row?.event, "agent_activity");
  assert.equal((page.json().data as AgentAuditPage).projectionVersion, 6);
  assert.equal(page.body.includes("private protected message"), false);
  assert.equal(page.body.includes("must never enter"), false);
  assert.equal(page.body.includes("sk-proj-abcdefgh12345678"), false);
  if (row?.event !== "agent_activity") {
    throw new Error("Generic observation missing");
  }
  assert.deepEqual(row.content, [protectedItem.descriptor]);
  assert.equal(
    (await inject("GET", contentPath)).statusCode,
    403,
    "metadata permission alone cannot disclose content",
  );
  const contentBinding = await grant("read_audit_content");
  assert.equal((await inject("GET", `${base}/aud_${randomUUID()}/content/${ref}`)).statusCode, 404);
  const sibling = await fixture.deployAgent("Other permitted audit target");
  await grant("read_audit", sibling);
  await grant("read_audit_content", sibling);
  const otherBase = `/namespaces/${sibling.namespace.id}/agents/${sibling.agent.id}/audit-events`;
  assert.equal((await inject("GET", otherBase)).statusCode, 200);
  const wrongTarget = await inject("GET", `${otherBase}/${id}/content/${ref}`);
  assert.equal(
    wrongTarget.statusCode,
    404,
    "a real event and reference cannot be read under a different permitted Agent",
  );
  assert.equal(wrongTarget.body.includes("private protected message"), false);
  const { expectDenied } = await checkDisclosure(t, {
    namespaceId: namespace.id,
    agentId: agent.id,
    path: contentPath,
    action: "audit.content.read",
    permission: "read_audit_content",
    details: { auditEventId: id, ref },
    data: { content: "private protected message" },
    privateText: "private protected message",
  });
  const migrator = new pg.Client({ connectionString: migrationUrl });
  await migrator.connect();
  let readRequestId: string;
  try {
    await migrator.query("BEGIN");
    await migrator.query("LOCK TABLE occ.audit_events IN SHARE MODE");
    const allowed = await inject("GET", contentPath);
    assert.equal(allowed.statusCode, 200, allowed.body);
    assert.equal(allowed.headers["cache-control"], "no-store");
    assert.equal(allowed.json().data.content, "private protected message");
    readRequestId = allowed.json().meta.requestId;
    await waitUntil(
      "the disclosure writer to block on the ledger",
      async () =>
        (
          await pool.query(
            "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%INSERT INTO occ.audit_events%') AS waiting",
          )
        ).rows[0].waiting,
    );
    const removed = await inject("DELETE", `${iam}/access-bindings/${contentBinding}`);
    assert.equal(removed.statusCode, 204, removed.body);
    assert.equal(
      (await inject("GET", contentPath)).statusCode,
      403,
      "signed-in caller without the current content grant stays denied during outage",
    );
    await expectDenied();
    await migrator.query("COMMIT");
  } finally {
    await migrator.query("ROLLBACK").catch(() => {});
    await migrator.end();
  }
  await waitUntil(
    "the content disclosure to arrive after recovery",
    async () =>
      (
        await pool.query(
          "SELECT 1 FROM occ.audit_events WHERE action='audit.content.read' AND details->'__occAuditMetadata'->>'requestId'=$1",
          [readRequestId],
        )
      ).rowCount === 1,
  );
  await grant("read_audit_content");
  const expiry = new pg.Client({ connectionString: migrationUrl });
  await expiry.connect();
  try {
    await expiry.query(
      "UPDATE occ.audit_content_descriptors SET expires_at=clock_timestamp()-interval '1 second' WHERE ref=$1",
      [ref],
    );
    assert.equal(
      (await expiry.query("SELECT 1 FROM occ.audit_content_payloads WHERE ref=$1", [ref])).rowCount,
      1,
    );
    assert.equal(
      (await inject("GET", contentPath)).statusCode,
      404,
      "expiry applies even before the cleanup job runs",
    );
    await expiry.query("SELECT occ.expire_audit_content(100)");
  } finally {
    await expiry.end();
  }
  assert.equal((await inject("GET", contentPath)).statusCode, 404);
  const expiredPage = await inject("GET", `${base}?limit=100&projectionVersion=6`);
  assert.equal(expiredPage.statusCode, 200, expiredPage.body);
  const expired = (expiredPage.json().data as AgentAuditPage).events.find(
    (event) => event.id === id,
  );
  assert.ok(expired?.event === "agent_activity");
  assert.deepEqual(expired.content, [
    { kind: "message_input", status: "expired", capturePolicyVersion: version },
  ]);
}
