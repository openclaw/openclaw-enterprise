import assert from "node:assert/strict";
import test from "node:test";
import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import {
  localMigratorDatabaseUrl,
  requiresPostgres,
  withPool,
} from "../helpers/postgres-database.mjs";
import { waitForLockWaiter } from "../helpers/postgres-locks.ts";
import { waitFor, within } from "../helpers/wait-for.ts";
import { namespaceMember } from "./staged-github-admission-fixture.ts";

const path = "/installation/agent-system-prompt";
const defaults = {
  version: 0,
  template: null,
  defaultTemplate:
    "{{#if repository_access}}\nYou have access to these repositories.\n{{repository_access}}\n{{/if}}",
  variables: ["repository_access"],
};
const example =
  "Summarize your findings.\n{{#if repository_access}}\nYou have access to these repositories. Ask before pushing.\n{{repository_access}}\n{{/if}}";
const canary = "private-org/private-repo";

test(
  "Installation prompt edits preserve authorization, versions and admitted text",
  requiresPostgres,
  async (t) => {
    const options = {
      label: "agent-prompt",
      authSecret: "agent-system-prompt-integration-session-secret",
      requestAudit: true,
      controllerOptions: { iamConfiguration: controllerIAMConfiguration(defaultUsersIAM()) },
    };
    const fixture = await createPostgresAgentApp(t, {
      ...options,
      appOptions: {
        provisionAuthAccount: (
          ...args: Parameters<ReturnType<typeof createPostgresAuthAccountProvisioner>>
        ) => provision(...args),
      },
    });
    const { controller, principal, pool, state, inject, app } = fixture;
    const installationId = controller.installation.id;
    const provision = createPostgresAuthAccountProvisioner({ state, installationId });
    await controller.applyIAMConfiguration();
    const read = async (server = fixture) => {
      const response = await server.inject("GET", path);
      assert.equal(response.statusCode, 200, response.body);
      return response.json().data;
    };
    const save = (expectedVersion: number, template: string | null) =>
      inject("PUT", path, { expectedVersion, template });

    const migratorUrl = localMigratorDatabaseUrl(fixture.databaseUrl);
    // Restore the absent singleton on repeated runs against the same disposable database.
    await withPool(migratorUrl, async (db) => {
      await db.query("DELETE FROM occ.installation_agent_system_prompt WHERE installation_id=$1", [
        installationId,
      ]);
    });
    assert.deepEqual(await read(), defaults);
    const empty = await fixture.deployAgent("No managed repositories");
    assert.deepEqual(empty.revision.systemPrompt, { templateVersion: 0, addition: "" });

    const startedAt = new Date().toISOString();
    const saved = await save(0, example);
    assert.equal(saved.statusCode, 200, saved.body);
    const first = { ...defaults, version: 1, template: example };
    assert.deepEqual(saved.json().data, first);
    const restarted = await createPostgresAgentApp(t, options);
    assert.deepEqual(await read(restarted), first);
    await assert.rejects(
      fixture.deployAgent("Unsupported Compute"),
      /Compute Driver cannot deliver the Installation's Agent system prompt/,
    );
    // This fixture stops at Compute admission. Runtime delivery is tested with the Gateway.
    Object.assign(fixture.computeDriver, { supportsSystemPrompt: true });

    // Version checking precedes no-op detection. Neither request may add a mutation audit.
    const stale = await save(0, example);
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, "RESOURCE_CONFLICT");
    const unchanged = await save(1, example);
    assert.equal(unchanged.statusCode, 200, unchanged.body);
    assert.deepEqual(unchanged.json().data, first);

    for (const template of [
      "{{#if repository_access}}unterminated",
      "{{#unless repository_access}}none{{/unless}}",
      "{{#if repository_access}}{{secret}}{{else}}none{{/if}}",
      "{{#if repository_access}}ok{{else}}{{secret}}{{/if}}",
      "{{> custom}}",
      "{{{repository_access}}}",
      "{{repository_access.name}}",
      "{{#if repository_access as |x|}}{{repository_access}}{{/if}}",
      "\ud800",
      "{{#if (lookup this 'secret')}}bad{{/if}}",
      "bad\0text",
      " \n\t",
      "é".repeat(4097),
    ]) {
      const rejected = await save(1, template);
      assert.equal(rejected.statusCode, 400, rejected.body);
    }
    for (const body of [
      { expectedVersion: 1, template: canary, repository_access: "client-supplied" },
      { expectedVersion: 1 },
      { expectedVersion: -1, template: canary },
      { expectedVersion: 1, template: canary + "{{unknown}}" },
    ]) {
      const rejected = await inject("PUT", path, body);
      assert.equal(rejected.statusCode, 400, rejected.body);
      assert.ok(!rejected.body.includes(canary));
    }
    assert.deepEqual(await read(), first);

    // Create an Agent through the member's session so Native IAM grants real owner rights.
    const base = `/namespaces/${empty.namespace.id}/agents`;
    const owner = await namespaceMember(
      { app, pool, inject, namespaceId: empty.namespace.id },
      "Prompt test Agent owner",
      [
        { action: "read", resourceKind: "namespace" },
        { action: "create", resourceKind: "agent" },
        { action: "read", resourceKind: "configuration" },
      ],
    );
    const created = await app.inject({
      method: "POST",
      url: base,
      headers: owner.headers,
      payload: {
        name: "Owner Agent",
        configurationId: empty.agent.configurationId,
        harnessAuth: { method: "runtime" },
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const owned = await app.inject({
      method: "GET",
      url: `${base}/${created.json().data.id}`,
      headers: owner.headers,
    });
    assert.equal(owned.statusCode, 200, owned.body);
    const denied = [
      await app.inject({ method: "GET", url: path, headers: owner.headers }),
      await app.inject({
        method: "PUT",
        url: path,
        headers: owner.headers,
        payload: { expectedVersion: 1, template: canary },
      }),
    ];
    for (const result of denied) {
      assert.equal(result.statusCode, 403, result.body);
      assert.ok(!result.body.includes(canary));
      assert.ok(!result.body.includes("Summarize your findings"));
    }
    assert.deepEqual(await read(), first);

    // Hold the revision INSERT after admission has read the prompt. An independent save must
    // complete before release, and the blocked deployment must retain the earlier pair.
    const competing = ["First", "Second"].map(
      (prefix) =>
        `${prefix} ${canary}{{#if repository_access}}: {{repository_access}}{{else}}: none{{/if}}`,
    );
    const winner = await withPool(migratorUrl, async (db) => {
      const lock = await db.connect();
      try {
        await lock.query("BEGIN");
        const backend = await lock.query("SELECT pg_backend_pid() AS pid");
        await lock.query("LOCK TABLE occ.agent_revisions IN SHARE MODE");
        const deployment = fixture.deployAgent("Concurrent prompt save");
        try {
          await Promise.race([
            waitForLockWaiter(pool, backend.rows[0].pid, "deployment to reach revision insert", {
              queryLike: "%INSERT INTO occ.agent_revisions%",
            }),
            deployment.then(() => assert.fail("revision committed while inserts were blocked")),
          ]);
          const results = await within(
            Promise.all(competing.map((template) => save(1, template))),
            "prompt saves during admission",
          );
          assert.deepEqual(results.map((result) => result.statusCode).sort(), [200, 409]);
          const index = results.findIndex((result) => result.statusCode === 200);
          const accepted = results[index]!;
          const conflict = results[1 - index]!;
          assert.equal(conflict.json().error.code, "RESOURCE_CONFLICT");
          assert.ok(!conflict.body.includes(canary));
          assert.deepEqual(accepted.json().data, {
            ...defaults,
            version: 2,
            template: competing[index],
          });
          return accepted;
        } finally {
          await lock.query("ROLLBACK");
          const { namespace, agent, revision } = await deployment;
          const stored = await state.read((view) =>
            view.revisions.findRevision(namespace.id, agent.id, revision.id),
          );
          assert.deepEqual(stored?.systemPrompt, {
            templateVersion: 1,
            addition: "Summarize your findings.\n",
          });
          assert.equal(Reflect.set(stored.systemPrompt, "addition", "Changed by a Driver"), false);
        }
      } finally {
        lock.release();
      }
    });
    assert.deepEqual(await read(restarted), winner.json().data);
    const next = await fixture.deployAgent("No repositories fallback");
    assert.deepEqual(next.revision.systemPrompt, {
      templateVersion: 2,
      addition:
        winner.json().data.template === competing[0]
          ? `First ${canary}: none`
          : `Second ${canary}: none`,
    });

    const disabled = await save(2, "");
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.deepEqual(disabled.json().data, { ...defaults, version: 3, template: "" });
    assert.deepEqual((await fixture.deployAgent("Disabled prompt")).revision.systemPrompt, {
      templateVersion: 3,
      addition: "",
    });
    const reset = await save(3, null);
    assert.equal(reset.statusCode, 200, reset.body);
    assert.deepEqual(await read(restarted), { ...defaults, version: 4 });
    assert.equal((await save(0, null)).statusCode, 409);

    // Check the PostgreSQL audit records after asynchronous request delivery completes.
    await waitFor("prompt audits", () =>
      state.auditDelivery.health().queuedEvents === 0 ? true : undefined,
    );
    const events = await pool.query(
      `SELECT kind, action, actor_id, resource_kind, resource_id, outcome,
              details->'__occAuditMetadata'->>'requestId' AS request_id,
              details - '__occAuditMetadata' AS details, to_jsonb(a) AS event
         FROM occ.audit_events a
        WHERE action LIKE 'openclaw.installation.agent_system_prompt.%' AND occurred_at >= $1
        ORDER BY (a.details->>'version')::integer`,
      [startedAt],
    );
    assert.ok(!JSON.stringify(events.rows).includes(canary));
    assert.ok(!JSON.stringify(events.rows).includes("Summarize your findings"));
    const mutations = events.rows.filter(
      (row) => row.kind === "mutation" && row.outcome === "success",
    );
    assert.deepEqual(
      mutations.map(({ event, ...row }) => row),
      [saved, winner, disabled, reset].map((result, index) => ({
        kind: "mutation",
        action: "openclaw.installation.agent_system_prompt.update",
        actor_id: principal.id,
        resource_kind: "installation",
        resource_id: installationId,
        outcome: "success",
        request_id: result.json().meta.requestId,
        details: { previousVersion: index, version: index + 1 },
      })),
    );
    for (const result of denied) {
      const event = events.rows.find(
        (row) =>
          row.kind === "authorization_denial" && row.request_id === result.headers["x-request-id"],
      );
      assert.ok(event, "an unauthorized prompt request must have an audit entry");
      assert.equal(event.actor_id, owner.id);
      assert.equal(event.resource_kind, "installation");
      assert.equal(event.resource_id, installationId);
      assert.equal(event.outcome, "denied");
    }
  },
);
