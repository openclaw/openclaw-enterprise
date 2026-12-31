import assert from "node:assert/strict";
import test from "node:test";
import { createPostgresAuthAccountProvisioner } from "../../apps/controller/src/auth/index.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "../helpers/default-users-iam.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { waitFor } from "../helpers/wait-for.ts";
import { namespaceMember } from "./staged-github-admission-fixture.ts";

const path = "/installation/agent-system-prompt";
const defaults = {
  template:
    "{{#if repository_access}}\nYou have access to these repositories.\n{{repository_access}}\n{{/if}}",
};
const example =
  "Summarize your findings.\n{{#if repository_access}}\nYou have access to these repositories. Ask before pushing.\n{{repository_access}}\n{{/if}}";
const canary = "private-org/private-repo";

test(
  "Installation prompt edits preserve authorization and admitted text",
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
    const save = (template: string | null) => inject("PUT", path, { template });

    assert.deepEqual(await read(), defaults);
    const empty = await fixture.deployAgent("No managed repositories");
    assert.deepEqual(empty.revision.systemPrompt, { addition: "" });

    const saved = await save(example);
    assert.equal(saved.statusCode, 200, saved.body);
    const first = { template: example };
    assert.deepEqual(saved.json().data, first);
    const restarted = await createPostgresAgentApp(t, options);
    assert.deepEqual(await read(restarted), first);
    await assert.rejects(
      fixture.deployAgent("Unsupported Compute"),
      /Compute Driver cannot deliver the Installation's Agent system prompt/,
    );
    // This fixture stops at Compute admission. Runtime delivery is tested with the Gateway.
    Object.assign(fixture.computeDriver, { supportsSystemPrompt: true });

    const rejectedIds: string[] = [];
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
      const rejected = await save(template);
      assert.equal(rejected.statusCode, 400, rejected.body);
      rejectedIds.push(rejected.json().meta.requestId);
    }
    for (const body of [
      { template: canary, repository_access: "client-supplied" },
      {},
      { template: 42 },
      { template: canary + "{{unknown}}" },
    ]) {
      const rejected = await inject("PUT", path, body);
      assert.equal(rejected.statusCode, 400, rejected.body);
      rejectedIds.push(rejected.json().meta.requestId);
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
        payload: { template: canary },
      }),
    ];
    for (const result of denied) {
      assert.equal(result.statusCode, 403, result.body);
      assert.ok(!result.body.includes(canary));
      assert.ok(!result.body.includes("Summarize your findings"));
    }
    assert.deepEqual(await read(), first);

    // The second controller can replace the template without changing admitted text.
    const { namespace, agent, revision } = await fixture.deployAgent("Original guidance");
    const template = `${canary}{{#if repository_access}}: {{repository_access}}{{else}}: none{{/if}}`;
    const edited = await restarted.inject("PUT", path, { template });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.deepEqual(edited.json().data, { template });
    assert.deepEqual(await read(), { template });
    const stored = await state.read((view) =>
      view.revisions.findRevision(namespace.id, agent.id, revision.id),
    );
    assert.deepEqual(stored?.systemPrompt, { addition: "Summarize your findings.\n" });
    assert.equal(Reflect.set(stored.systemPrompt, "addition", "Changed by a Driver"), false);
    const next = await fixture.deployAgent("No repositories fallback");
    assert.deepEqual(next.revision.systemPrompt, { addition: `${canary}: none` });

    const disabled = await save("");
    assert.equal(disabled.statusCode, 200, disabled.body);
    assert.deepEqual(disabled.json().data, { template: "" });
    assert.deepEqual(await read(restarted), { template: "" });
    assert.deepEqual((await fixture.deployAgent("Disabled prompt")).revision.systemPrompt, {
      addition: "",
    });
    const reset = await save(null);
    assert.equal(reset.statusCode, 200, reset.body);
    assert.deepEqual(reset.json().data, defaults);
    assert.deepEqual(await read(restarted), defaults);

    // Match both controllers' asynchronous audit records by request, regardless of delivery order.
    await waitFor("prompt audits", () =>
      [state, restarted.state].every((writer) => writer.auditDelivery.health().queuedEvents === 0)
        ? true
        : undefined,
    );
    const changes = [saved, edited, disabled, reset];
    const events = await pool.query(
      `SELECT kind, action, actor_id, resource_kind, resource_id, outcome,
              details->'__occAuditMetadata'->>'requestId' AS request_id,
              details - '__occAuditMetadata' AS details, to_jsonb(a) AS event
         FROM occ.audit_events a
        WHERE details->'__occAuditMetadata'->>'requestId' = ANY($1::text[])`,
      [[...rejectedIds, ...[...changes, ...denied].map((result) => result.json().meta.requestId)]],
    );
    assert.ok(!JSON.stringify(events.rows).includes(canary));
    assert.ok(!JSON.stringify(events.rows).includes("Summarize your findings"));
    assert.equal(
      events.rows.filter((row) => row.kind === "mutation" && row.outcome === "success").length,
      changes.length,
    );
    for (const result of changes) {
      const mutations = events.rows.filter(
        (row) => row.kind === "mutation" && row.request_id === result.json().meta.requestId,
      );
      assert.deepEqual(
        mutations.map(({ event, ...row }) => row),
        [
          {
            kind: "mutation",
            action: "openclaw.installation.agent_system_prompt.update",
            actor_id: principal.id,
            resource_kind: "installation",
            resource_id: installationId,
            outcome: "success",
            request_id: result.json().meta.requestId,
            details: {},
          },
        ],
      );
    }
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
