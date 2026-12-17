import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import type { AuditEvent } from "../../packages/contracts/src/index.ts";
import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import type { PlatformOperation, PlatformUnitOfWork } from "../../packages/occ/src/index.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { assertSameAnswer } from "../helpers/refusal-answers.ts";
import {
  agentPrincipalDenied,
  callerDenied,
  currentHarnessAuthDenied,
} from "../helpers/refusal-text.mjs";
import {
  createDenied,
  createRestricted,
  INSTALLATION_ADMINISTER_DENIED,
  NAMESPACE_CREATE_DENIED,
  namespaceDeleteDenied,
} from "../helpers/refusal-access.ts";
import { grantConfiguredNamespaceRole, liftRestriction, restrict } from "../helpers/iam-grants.ts";

type Body = Record<string, unknown> | undefined;
type Fixture = Awaited<ReturnType<typeof createConsoleAppFixture>>;
type Grants = Parameters<Fixture["createNamespaceMember"]>[2];

// A signed-in Namespace member whose one Role holds exactly `grants`.
async function memberSession(fixture: Fixture, label: string, namespaceId: string, grants: Grants) {
  const member = await fixture.createNamespaceMember(label, namespaceId, grants);
  return fixture.signIn(member.credentials);
}

// The production Fastify app with the Native IAM Driver and a live policy (finding 2534). A
// caller's own 403 names the grant its request checked and gives a next step. It never names an ID
// the request did not carry, never tells a Restriction from a missing grant, and reads the same
// for an unknown resource as for one the caller cannot read.
test("a caller's own denial names the missing grant without disclosing what the caller cannot see", async (t) => {
  const fixture = await createConsoleAppFixture(t, {
    agentRuntimeLogs: { enabled: true, cursorSecret: `caller-denial-${randomUUID()}` },
  });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Caller denials", { ready: true });
  const values = createHarnessConfiguration("openclaw", "gpt-4.1");
  const agent = await fixture.createAgent(namespace.id, "Denied Agent", values);
  const unknownAgentId = `agt_${randomUUID()}`;
  const agents = `/namespaces/${namespace.id}/agents`;

  // Namespace read only: every Agent operation below checks a grant the member lacks.
  const session = await memberSession(fixture, "no-grant", namespace.id, [["read", "namespace"]]);
  const refusal = async (
    method: string,
    path: string,
    body?: Body,
    as: typeof session = session,
  ): Promise<{ code: string; message: string }> => {
    const response = await fixture.request(method, path, { session: as, body });
    assertApiError(response, 403, "FORBIDDEN", `${method} ${path}`);
    return response.body.error;
  };

  // The console and the CLI name the log grant in the same words (finding 2599).
  const logsGrant = "Agent read_logs (or Agent administer)";
  const exactCases: readonly [string, string, (id: string) => string, Body, string][] = [
    ["read", "GET", (id) => `${agents}/${id}`, undefined, "Agent read"],
    [
      "update",
      "PATCH",
      (id) => `${agents}/${id}`,
      { configurationId: agent.configurationId },
      "Agent update",
    ],
    ["delete", "DELETE", (id) => `${agents}/${id}`, undefined, "Agent delete"],
    ["deploy", "POST", (id) => `${agents}/${id}/deploy`, undefined, "Agent deploy"],
    [
      "read logs",
      "GET",
      (id) => `${agents}/${id}/deployments/rev_${randomUUID()}/runtime/logs?source=gateway`,
      undefined,
      logsGrant,
    ],
  ];
  for (const [label, method, path, body, grant] of exactCases) {
    // The text depends only on the request: an Agent the member cannot read and an ID that
    // names no Agent get the same status, code and sentence, each with the ID it sent.
    assert.deepEqual(
      await refusal(method, path(agent.id), body),
      { code: "FORBIDDEN", message: callerDenied(grant, `Agent ${agent.id}`) },
      label,
    );
    assert.deepEqual(
      await refusal(method, path(unknownAgentId), body),
      { code: "FORBIDDEN", message: callerDenied(grant, `Agent ${unknownAgentId}`) },
      `${label} of an unknown Agent`,
    );
  }

  // A create refusal names the permission and any Namespace supplied by the request.
  assert.equal(
    (
      await refusal("POST", `/namespaces/${namespace.id}/credential-sources`, {
        name: "Refused",
        type: "static",
        secret: "synthetic-value",
      })
    ).message,
    createDenied("CredentialSource", namespace.id),
  );
  assert.equal(
    (await refusal("POST", "/namespaces", { name: "Refused Namespace" })).message,
    NAMESPACE_CREATE_DENIED,
  );
  assert.deepEqual(await refusal("DELETE", `/namespaces/${namespace.id}`), {
    code: "FORBIDDEN",
    message: namespaceDeleteDenied(namespace.id),
  });

  // Installation administration, from the route's own check and from the controller's.
  assert.equal((await refusal("GET", "/backends")).message, INSTALLATION_ADMINISTER_DENIED);
  assert.equal(
    (await refusal("GET", `/namespaces/${namespace.id}/iam/roles`)).message,
    INSTALLATION_ADMINISTER_DENIED,
  );

  // A Restriction denies a member who holds the grant; the member above holds none. Both get
  // the same answer, so the text never tells that an operator wrote a rule for this Agent.
  const restricted = await fixture.createAgent(namespace.id, "Restricted Agent", values);
  const readerSession = await memberSession(fixture, "restricted-reader", namespace.id, [
    ["read", "namespace"],
    ["read", "agent"],
  ]);
  restrict(fixture.policy, "read", "agent", {
    namespaceId: namespace.id,
    resourceId: restricted.id,
  });
  const restrictedPath = `${agents}/${restricted.id}`;
  const byRestriction = await refusal("GET", restrictedPath, undefined, readerSession);
  assert.deepEqual(byRestriction, await refusal("GET", restrictedPath));
  assert.equal(byRestriction.message, callerDenied("Agent read", `Agent ${restricted.id}`));

  // A secondary grant names its ID only when the request carried it. Updating an Agent sends
  // the Configuration ID, so its Configuration read names it; deploying sends none, so the same
  // check on the stored Configuration names no ID.
  const editorSession = await memberSession(fixture, "agent-editor", namespace.id, [
    ["read", "namespace"],
    ["read", "agent"],
    ["update", "agent"],
    ["deploy", "agent"],
  ]);
  const sent = await refusal(
    "PATCH",
    `${agents}/${agent.id}`,
    { configurationId: agent.configurationId },
    editorSession,
  );
  assert.equal(
    sent.message,
    callerDenied("Configuration read", `Configuration ${agent.configurationId}`),
  );
  const stored = await refusal(
    "POST",
    `${agents}/${agent.id}/deploy`,
    { development: true },
    editorSession,
  );
  assert.equal(
    stored.message,
    callerDenied("Configuration read", "a Configuration this request uses"),
  );

  // A stored resource the caller may already read is named (finding 2594). Deploying reads the
  // Agent's model Source from its stored Harness binding; a deployer without Source operate learns
  // its ID only when it holds Source read, which already shows that ID, and Agent read, which
  // already shows that this Agent binds it.
  assert.ok(agent.harnessAuth?.method === "credential_source");
  const sourceId = agent.harnessAuth.sourceId;
  const deployer: Grants = [
    ["read", "namespace"],
    ["read", "agent"],
    ["deploy", "agent"],
    ["read", "configuration"],
  ];
  const deployRefusal = async (label: string, grants: Grants) =>
    refusal(
      "POST",
      `${agents}/${agent.id}/deploy`,
      { development: true },
      await memberSession(fixture, label, namespace.id, grants),
    );
  assert.equal(
    (await deployRefusal("deployer-unread-source", deployer)).message,
    callerDenied("CredentialSource operate", "a CredentialSource this request uses"),
  );
  assert.equal(
    (await deployRefusal("deployer-read-source", [...deployer, ["read", "credential_source"]]))
      .message,
    callerDenied("CredentialSource operate", `CredentialSource ${sourceId}`),
  );
  // Source read without Agent read: the caller may read the Source but not the Agent record that
  // binds it, so the text names no Source.
  const withoutAgentRead = deployer.filter(
    ([action, kind]) => !(action === "read" && kind === "agent"),
  );
  assert.equal(
    (
      await deployRefusal("deployer-read-source-not-agent", [
        ...withoutAgentRead,
        ["read", "credential_source"],
      ])
    ).message,
    callerDenied("CredentialSource operate", "a CredentialSource this request uses"),
  );
  // An Agent's SandboxPolicy ID derives from the Agent ID the path carries, so its denial names it.
  // Agent read without SandboxPolicy read, the same grants as the restricted reader above.
  assert.equal(
    (
      await refusal(
        "GET",
        `${agents}/${agent.id}/sandbox-policy/networking`,
        undefined,
        readerSession,
      )
    ).message,
    callerDenied("SandboxPolicy read", `SandboxPolicy sbp_${agent.id.slice(4)}`),
  );
});

// Finding 2592: when the Agent's own service principal lacks Source operate on its model
// credential, deploy is refused for the Agent, not the caller. That Source comes from the Agent's
// stored binding, so the refusal names it only to a caller who may read both it and the Agent,
// and never names the principal. Source read alone shows the Source, not that this Agent uses it.
test("an Agent principal's deploy refusal names its bound Source only to a caller who may read it and the Agent", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Agent principal denials", { ready: true });
  const agent = await fixture.createAgent(
    namespace.id,
    "Principal denied Agent",
    createHarnessConfiguration("openclaw", "gpt-4.1"),
  );
  assert.ok(agent.harnessAuth?.method === "credential_source");
  const sourceId = agent.harnessAuth.sourceId;
  // The Agent's principal loses its grant on the model credential; the callers below keep theirs.
  const agentGrants = fixture.policy.bindings.filter(
    (binding: { subjectId?: string }) => binding.subjectId === agent.servicePrincipalId,
  );
  assert.ok(agentGrants.length > 0);
  fixture.policy.bindings.splice(
    0,
    Infinity,
    ...fixture.policy.bindings.filter(
      (binding: { subjectId?: string }) => binding.subjectId !== agent.servicePrincipalId,
    ),
  );
  const deployPath = `/namespaces/${namespace.id}/agents/${agent.id}/deploy`;
  const deployGrants: Grants = [
    ["read", "namespace"],
    ["deploy", "agent"],
    ["read", "configuration"],
    ["operate", "credential_source"],
  ];
  const refusal = async (label: string, grants: Grants) => {
    const response = await fixture.request("POST", deployPath, {
      body: { development: true },
      session: await memberSession(fixture, label, namespace.id, grants),
    });
    assertApiError(response, 403, "FORBIDDEN", label);
    return response.body.error.message as string;
  };

  // Deploy-only: the caller's own grants pass, but it cannot read the Source, so the text names
  // the Agent it sent and no Source.
  const hidden = await refusal("deploy-only", deployGrants);
  assert.equal(
    hidden,
    agentPrincipalDenied(
      `Agent ${agent.id}`,
      "one of its bound CredentialSources",
      "CredentialSource operate",
    ),
  );
  assert.equal(hidden.includes(sourceId), false);
  assert.equal(hidden.includes(agent.servicePrincipalId), false);
  // Source read or Agent read alone: the caller sees the Source or the Agent record, never both,
  // so it cannot already tell that this Agent binds this Source and the text names none.
  const generic = agentPrincipalDenied(
    `Agent ${agent.id}`,
    "one of its bound CredentialSources",
    "CredentialSource operate",
  );
  for (const [label, grant] of [
    ["deploy-and-source-read", ["read", "credential_source"]],
    ["deploy-and-agent-read", ["read", "agent"]],
  ] as const) {
    assert.equal(await refusal(label, [...deployGrants, grant]), generic, label);
  }
  // Both reads: the caller can already see the Source and the binding, so the Source is named.
  const named = await refusal("deploy-source-and-agent-read", [
    ...deployGrants,
    ["read", "credential_source"],
    ["read", "agent"],
  ]);
  assert.equal(
    named,
    agentPrincipalDenied(
      `Agent ${agent.id}`,
      `CredentialSource ${sourceId}`,
      "CredentialSource operate",
    ),
  );
});

test("a missing Agent Source grant records the exact denial before revision delivery", async (t) => {
  const fixture = await createConsoleAppFixture(t, { recordOperations: true });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Agent principal denial", { ready: true });
  const source = await fixture.createStaticSource(namespace.id, "Model key", "synthetic-model-key");
  const base = `/namespaces/${namespace.id}/agents`;
  const agent = await fixture.createAgent(
    namespace.id,
    "Ungranted Agent",
    createHarnessConfiguration("openclaw", "gpt-4.1"),
    { harnessAuth: { method: "credential_source", sourceId: source.id } },
  );
  // This selected Native IAM evaluator reads the fixture's separate policy state. OCC cannot
  // safely write an automatic grant into that authority, so the Agent's real denial must surface.
  const denied = await fixture.request("POST", `${base}/${agent.id}/deploy`, {
    body: { development: true },
  });
  assertApiError(denied, 403, "FORBIDDEN", "Agent principal");
  const denial = fixture.auditSink.events.findLast(
    (entry: AuditEvent) => entry.kind === "authorization_denial",
  );
  assert.ok(denial);
  assert.equal(denial.reasonCode, "AGENT_PRINCIPAL_NOT_AUTHORIZED");
  assert.equal(denial.details?.servicePrincipalId, agent.servicePrincipalId);
  assert.deepEqual(denial.details?.resource, {
    kind: "credential_source",
    id: source.id,
    namespaceId: namespace.id,
  });
  const revisions = await fixture.request("GET", `${base}/${agent.id}/revisions`);
  assert.deepEqual(revisions.data, []);
  const operations: readonly PlatformOperation[] = await fixture.controller.transact(
    (unit: PlatformUnitOfWork) => unit.operations.list(),
  );
  assert.equal(
    operations.some(
      (operation) => operation.kind === "agent_revision" && operation.namespaceId === namespace.id,
    ),
    false,
  );
});

// Source read alone must not reveal that an unreadable Configuration binds the Source.
// The caller needs read access to both records before the denial can name the Source.
test("a stored binding's denial names its Source only to a caller who may read the record that binds it", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Stored binding denials", { ready: true });
  const source = await fixture.createStaticSource(
    namespace.id,
    "Bound token",
    "synthetic-bound-token",
  );
  const configuration = await fixture.createConfiguration(
    namespace.id,
    {},
    { secretBindings: { EXTERNAL_API_TOKEN: { source: source.ref, delivery: { type: "env" } } } },
  );
  const collection = `/namespaces/${namespace.id}/configurations/`;
  const path = `${collection}${configuration.id}`;
  const body = { values: {} };
  // Sending only values makes the save check the previously stored binding.
  const refusal = async (suffix: string, grants: Grants) => {
    const session = await memberSession(fixture, `configuration-${suffix}`, namespace.id, [
      ["read", "namespace"],
      ["update", "configuration"],
      ["read", "credential_source"],
      ...grants,
    ]);
    const response = await fixture.request("PATCH", path, { session, body });
    assertApiError(response, 403, "FORBIDDEN", `configuration ${suffix}`);
    return response.body.error.message as string;
  };
  assert.equal(
    await refusal("source-read", []),
    callerDenied("CredentialSource operate", "a CredentialSource this request uses"),
  );
  assert.equal(
    await refusal("source-and-record-read", [["read", "configuration"]]),
    callerDenied("CredentialSource operate", `CredentialSource ${source.id}`),
  );

  // Without update permission, the stored-binding check never runs. A known Configuration and
  // an unknown ID must therefore return the same denial even when the caller reads both records.
  const reader = await memberSession(fixture, "configuration-reader", namespace.id, [
    ["read", "namespace"],
    ["read", "configuration"],
    ["read", "credential_source"],
  ]);
  await assertSameAnswer(
    (id: string) => fixture.request("PATCH", `${collection}${id}`, { session: reader, body }),
    [configuration.id, `${configuration.id.split("_")[0]}_${randomUUID()}`],
    { label: "configuration" },
  );
});

// Every Agent update checks the caller's grant on the Agent's current Harness authentication,
// even an update that replaces it, so a member cannot swap out a credential she may not use. Her
// denial says that this is the current one (finding D763), and names its Source only when she may
// read it and the Agent.
test("an Agent update's denial on the current Harness authentication says every update checks it", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Current Harness authentication", {
    ready: true,
  });
  const values = createHarnessConfiguration("openclaw", "gpt-4.1");
  const agent = await fixture.createAgent(namespace.id, "Harness Agent", values);
  assert.ok(agent.harnessAuth?.method === "credential_source");
  const current = agent.harnessAuth.sourceId;
  const replacement = await fixture.createStaticSource(
    namespace.id,
    "replacement-model-key",
    `synthetic-replacement-${randomUUID()}`,
  );
  const editor: Grants = [
    ["read", "namespace"],
    ["read", "agent"],
    ["update", "agent"],
    ["read", "configuration"],
  ];
  const path = `/namespaces/${namespace.id}/agents/${agent.id}`;
  const replace = { method: "credential_source", sourceId: replacement.id };
  const cases: readonly [string, Grants, string][] = [
    ["unread", editor, "a CredentialSource this request uses"],
    ["read", [...editor, ["read", "credential_source"]], `CredentialSource ${current}`],
  ];
  for (const [label, grants, target] of cases) {
    const session = await memberSession(fixture, `harness-${label}`, namespace.id, grants);
    // A plain save and a save that replaces the credential get the same denial.
    for (const body of [
      { configurationId: agent.configurationId },
      {
        configurationId: agent.configurationId,
        harnessAuth: replace,
        credentialSources: [{ sourceId: replacement.id }],
      },
    ]) {
      const response = await fixture.request("PATCH", path, { session, body });
      assertApiError(response, 403, "FORBIDDEN", label);
      assert.equal(
        response.body.error.message,
        currentHarnessAuthDenied("CredentialSource operate", target),
        label,
      );
    }
  }
});

// An evidence-backed Restriction reason can go to the caller who administers the Installation.
// The member's ordinary denial stays identical whether or not a Restriction applies.
test("a create a Restriction denies names it only to an Installation administrator", async (t) => {
  const auditSink = new InMemoryAuditSink();
  const fixture = await createConsoleAppFixture(t, { auditSink });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Restricted creation", { ready: true });
  const configuration = await fixture.createConfiguration(
    namespace.id,
    createHarnessConfiguration("openclaw", "gpt-4.1"),
  );
  const source = await fixture.createStaticSource(
    namespace.id,
    "restricted-model-key",
    `synthetic-restricted-${randomUUID()}`,
  );
  const member = await memberSession(fixture, "restricted-member", namespace.id, [
    ["read", "namespace"],
  ]);
  const path = `/namespaces/${namespace.id}/agents`;
  const body = {
    name: "Refused Agent",
    configurationId: configuration.id,
    harnessAuth: { method: "credential_source", sourceId: source.id },
    credentialSources: [{ sourceId: source.id }],
  };
  const withoutRestriction = await fixture.request("POST", path, { session: member, body });
  assertApiError(withoutRestriction, 403, "FORBIDDEN", "member without a grant or Restriction");
  const restriction = restrict(fixture.policy, "create", "agent", { namespaceId: namespace.id });
  const firstEvent = auditSink.events.length;

  const administrator = await fixture.request("POST", path, { body });
  assertApiError(administrator, 403, "FORBIDDEN", "administrator");
  assert.equal(administrator.body.error.message, createRestricted("Agent", namespace.id));
  const refused = await fixture.request("POST", path, { session: member, body });
  assertApiError(refused, 403, "FORBIDDEN", "member");
  assert.deepEqual(refused.body.error, withoutRestriction.body.error);
  assert.equal(refused.body.error.message, createDenied("Agent", namespace.id));
  // Checking administration is not audited: each refused create records its one denial.
  assert.deepEqual(
    auditSink.events
      .slice(firstEvent)
      .map((event) => [
        event.kind,
        event.authorization?.action,
        event.authorization?.resource.kind,
      ]),
    [
      ["authorization_denial", "create", "agent"],
      ["authorization_denial", "create", "agent"],
    ],
  );

  // Without the Restriction the administrator creates the Agent: the text followed the rule.
  liftRestriction(fixture.policy, restriction);
  assert.equal((await fixture.request("POST", path, { body })).status, 201);
});

test("a permitted Namespace member can still create a Credential Source and delete an empty Namespace", async (t) => {
  const fixture = await createConsoleAppFixture(t);
  await fixture.bootstrap();
  const writable = await fixture.createNamespace("Granted creation", { ready: true });
  // Enrolling the first Source selects the installation’s credential owner for both Namespaces.
  await fixture.createStaticSource(writable.id, "Existing", "synthetic-existing");
  const empty = await fixture.createNamespace("Granted deletion", { ready: true });
  const member = await fixture.createAccountWithPolicy("granted-member", ({ id }) => {
    grantConfiguredNamespaceRole(fixture.policy, id, {
      name: "source-creator",
      namespaceId: writable.id,
      permissions: { namespace: ["read"], credential_source: ["create"] },
    });
    grantConfiguredNamespaceRole(fixture.policy, id, {
      name: "namespace-deleter",
      namespaceId: empty.id,
      permissions: { namespace: ["read", "delete"] },
    });
  });
  const session = await fixture.signIn(member.credentials);
  assert.equal((await fixture.request("GET", "/installation", { session })).status, 403);
  for (const [namespaceId, canDeleteNamespace] of [
    [writable.id, false],
    [empty.id, true],
  ] as const) {
    const permissions = await fixture.request("GET", `/namespaces/${namespaceId}/permissions`, {
      session,
    });
    assert.equal(permissions.status, 200);
    assert.deepEqual(permissions.data, {
      agents: { create: false },
      installation: { administer: false, createNamespace: false },
      delete: canDeleteNamespace,
      publishPlugins: false,
    });
  }
  const source = { name: "Shared model", type: "static", secret: "synthetic-value" };
  const deniedSource = await fixture.request("POST", `/namespaces/${empty.id}/credential-sources`, {
    session,
    body: source,
  });
  assertApiError(
    deniedSource,
    403,
    "FORBIDDEN",
    "create a Credential Source outside the bound Namespace",
  );
  const deniedDelete = await fixture.request("DELETE", `/namespaces/${writable.id}`, { session });
  assertApiError(deniedDelete, 403, "FORBIDDEN", "delete outside the bound Namespace");
  assert.equal(
    (
      await fixture.request("POST", `/namespaces/${writable.id}/credential-sources`, {
        session,
        body: source,
      })
    ).status,
    201,
  );
  assert.equal(
    (await fixture.request("DELETE", `/namespaces/${empty.id}`, { session })).status,
    202,
  );
});
