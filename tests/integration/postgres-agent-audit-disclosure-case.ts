import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import type { Pool } from "pg";
import type { ComputeDriver } from "../../packages/contracts/src/index.ts";
import { commitAckProxy } from "../fixtures/postgres-commit-ack-proxy.ts";
import { authenticatedHeaders, signInToControllerApp } from "../helpers/auth-session.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, withPool } from "../helpers/postgres-database.mjs";
import { waitUntil } from "../helpers/wait-for.ts";

type Fixture = Awaited<ReturnType<typeof createPostgresAgentApp>>;
export async function createAuditReader({ app, inject }: Fixture) {
  const credentials = {
    email: `audit-reader-${randomUUID()}@example.com`,
    password: `test-password-${randomUUID()}`,
  };
  const account = await inject("POST", "/api/auth/accounts", { ...credentials, name: "Analyst" });
  assert.equal(account.statusCode, 201, account.body);
  const session = await signInToControllerApp(app, credentials);
  return {
    id: account.json().data.principalId as string,
    credentials,
    get: (url: string, server = app) =>
      server.inject({
        method: "GET",
        url,
        headers: authenticatedHeaders(session, { host: "127.0.0.1" }),
      }),
  };
}

export async function grantAgentPermission(
  { inject, principal }: Fixture,
  iamPath: string,
  agentId: string,
  action: "read" | "read_audit" | "read_audit_content",
  subjectId = principal.id,
) {
  const role = await inject("POST", `${iamPath}/roles`, {
    permissions: [{ action, resourceKind: "agent" }],
  });
  assert.equal(role.statusCode, 201, role.body);
  const binding = {
    subjectKind: "identity",
    subjectId,
    roleId: role.json().data.id,
    resourceKind: "agent",
    resourceId: agentId,
  };
  const grant = await inject("POST", `${iamPath}/access-bindings`, binding);
  assert.equal(grant.statusCode, 201, grant.body);
  return { binding, grant };
}

export type AuditReader = Awaited<ReturnType<typeof createAuditReader>>;

interface Disclosure {
  namespaceId: string;
  agentId: string;
  path: string;
  action: string;
  permission: "read_audit" | "read_audit_content";
  details: object;
  data: object;
  privateText?: string;
  gateway?: { key: string; driver: ComputeDriver };
}

export type CheckDisclosure = ReturnType<typeof disclosureChecks>;

export function disclosureChecks(
  fixture: Fixture,
  migrationUrl: string,
  authSecret: string,
  reader: AuditReader,
) {
  return async (t: TestContext, target: Disclosure) => {
    const { namespaceId, agentId, action, path, gateway } = target;
    const { pool, state } = fixture;
    assert.ok(databaseUrl);
    // Use the same evidence and signed-in reader on two API instances. Each
    // transport fault drops one real COMMIT reply after the authority check.
    const proxy = await commitAckProxy(databaseUrl, {
      transactionStatement: "SELECT occ.hold_agent_audit_policy($1)",
    });
    t.after(() => proxy.close());
    const strict = await createPostgresAgentApp(t, {
      label: "agent-audit",
      authSecret,
      requestAudit: true,
      requireDisclosureReceipt: true,
      transportDatabaseUrl: proxy.url,
      appOptions: {
        agentAuditCursorSecret: authSecret,
        nativeAdmin: { enabled: false, domain: "agent.oce.localhost" },
        ...(gateway && { nativeAdminGatewayApiKey: async () => gateway.key }),
      },
    });
    t.after(() => strict.state.auditDelivery.close());
    if (gateway) {
      strict.controller.registerDriver(gateway.driver);
      strict.controller.selectDriver("compute", gateway.driver.id);
    }
    const read = () => reader.get(path, strict.app);
    type Response = Awaited<ReturnType<typeof read>>;
    const receipts = async (response: Response) =>
      (
        await pool.query(
          `SELECT actor_id, namespace_id, resource_id, action, outcome, details FROM occ.audit_events
       WHERE kind='access' AND details->'__occAuditMetadata'->>'requestId'=$1
       AND action IN ('openclaw.audit.agent.read','openclaw.audit.agent.message.read','audit.content.read')`,
          [response.json().meta.requestId],
        )
      ).rows;
    async function committed(response: Response) {
      const rows = await receipts(response);
      assert.equal(rows.length, 1);
      assert.partialDeepStrictEqual(rows[0], {
        actor_id: reader.id,
        namespace_id: namespaceId,
        resource_id: agentId,
        action,
        outcome: "success",
        details: {
          ...target.details,
          __occAuditMetadata: {
            authorization: {
              principalId: reader.id,
              action: target.permission,
              resource: { kind: "agent", id: agentId, namespaceId },
            },
          },
        },
      });
      if (target.privateText) {
        assert.ok(!JSON.stringify(rows).includes(target.privateText));
      }
    }
    function unavailable(response: Response) {
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().error.code, "DEPENDENCY_UNAVAILABLE");
      assert.equal(response.json().data, undefined);
      if (target.privateText) {
        assert.ok(!response.body.includes(target.privateText));
      }
    }
    // Linked chat releases its first transaction before Gateway I/O. Drop
    // the reply to the final authorization transaction, which owns the receipt.
    proxy.arm({ skipCommits: gateway ? 1 : 0 });
    const unknown = await read();
    assert.ok(proxy.observedCommit);
    unavailable(unknown);
    assert.match(unknown.json().error.message, /outcome is unknown/);
    await committed(unknown);

    const success = await read();
    assert.equal(success.statusCode, 200);
    assert.partialDeepStrictEqual(success.json().data, target.data);
    if (target.permission === "read_audit") {
      assert.deepEqual(success.json().data.events, []);
    }
    await committed(success);

    await withPool(migrationUrl, async (migrator: Pool) => {
      await migrator.query(`ALTER TABLE occ.audit_events ADD CONSTRAINT reject_agent_disclosure
        CHECK (action NOT IN ('openclaw.audit.agent.read','openclaw.audit.agent.message.read','audit.content.read')) NOT VALID`);
      try {
        const refused = await read();
        unavailable(refused);
        assert.deepEqual(await receipts(refused), []);
        const losses = state.auditDelivery.health().lostEvents;
        const allowed = await reader.get(path);
        assert.equal(allowed.statusCode, 200);
        assert.partialDeepStrictEqual(allowed.json().data, target.data);
        await waitUntil(
          "background disclosure rejection",
          () => state.auditDelivery.health().lostEvents > losses,
        );
        assert.deepEqual(await receipts(allowed), []);
      } finally {
        await migrator.query(
          "ALTER TABLE occ.audit_events DROP CONSTRAINT reject_agent_disclosure",
        );
      }
    });
    const expectDenied = async () => {
      const denied = await read();
      assert.equal(denied.statusCode, 403);
      assert.equal(denied.json().data, undefined);
      if (target.privateText) {
        assert.ok(!denied.body.includes(target.privateText));
      }
      assert.deepEqual(await receipts(denied), []);
    };
    return { expectDenied, strict: strict.app, receipts };
  };
}
