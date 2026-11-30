import assert from "node:assert/strict";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import test, { type TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import type { Permission } from "../../packages/contracts/src/index.ts";
import { validateNativeIAMState } from "../../packages/iam/src/index.ts";
import { AuthorizationDeniedError, OpenClawController } from "../../packages/occ/src/index.ts";
import {
  ControllerWorkspaceFileUnknownOutcomeError,
  type ControllerWorkspaceFileReadRequest,
  type ControllerWorkspaceFileWriteRequest,
  type ControllerWorkspaceFilesAccess,
} from "../../apps/controller/src/gateway/contracts.ts";
import { createNativeWorkspaceFilesAccess } from "../../apps/controller/src/gateway/workspace-files-client.ts";
import { createFastifyApp, type ControllerApp } from "../../apps/controller/src/index.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import { selfSigned } from "../helpers/certificates.ts";
import { fetchLoopback } from "../helpers/console-fixture-transport.ts";
import { listen } from "../helpers/listen.ts";
import { createTestSecretDriver } from "../helpers/secret-driver.mjs";
import { createDevelopmentComputeDriver } from "../helpers/development.ts";
import {
  createTenantReaderFixture,
  tenantRequest as request,
  type TenantReaderApp,
  type TenantRequestOptions,
} from "../helpers/tenant-reader-app.ts";
import { bindRole, liftRestriction, restrict } from "../helpers/iam-grants.ts";
import {
  workspaceVersionStarting,
  workspaceWithoutRunningVersion,
} from "../helpers/refusal-text.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const installationId = "ins_4033697e-6397-4cc6-9b04-8ec17af78cf1";
const publicOrigin = "https://console.oce.localhost";

const administratorPermissions: Permission[] = [
  { action: "administer", resourceKind: "installation" },
  { action: "read", resourceKind: "installation" },
  { action: "create", resourceKind: "namespace" },
  { action: "read", resourceKind: "namespace" },
  { action: "create", resourceKind: "configuration" },
  { action: "read", resourceKind: "configuration" },
  { action: "create", resourceKind: "secret" },
  { action: "operate", resourceKind: "secret" },
  { action: "create", resourceKind: "agent" },
  { action: "read", resourceKind: "agent" },
  { action: "update", resourceKind: "agent" },
  { action: "deploy", resourceKind: "agent" },
  { action: "operate", resourceKind: "agent" },
  { action: "read", resourceKind: "agent_revision" },
];

type FixtureOverrides = {
  workspaceFilesUnconfigured?: boolean;
  workspaceFileRequestTimeoutMs?: number;
};
type FixtureOptions = {
  workspaceFilesAccess: ControllerWorkspaceFilesAccess | undefined;
  workspaceFileRequestTimeoutMs?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

function assertResource(value: unknown): asserts value is Record<string, unknown> & { id: string } {
  assert.equal(typeof record(value).id, "string");
}

function resourceOf(result: RequestResult): Record<string, unknown> & { id: string } {
  const data = result.payload.data;
  assertResource(data);
  return data;
}

function errorOf(result: RequestResult) {
  return record(result.payload.error);
}

type RequestResult = Awaited<ReturnType<typeof request>>;
type BaseFixture = Awaited<ReturnType<typeof createTenantReaderFixture<FixtureOverrides>>>;
type SharedFixture = BaseFixture & { controller: OpenClawController };
type Fixture = Omit<SharedFixture, "app"> & {
  app: TenantReaderApp;
  firstAuditEvent: number;
};

// An app and two signed-in accounts cost far more than a case, so cases share one bootstrapped
// app and run one at a time. Each gets a new Namespace and Agent, its own workspace file
// provider (the app's forwards to the running case's) and the audit events since it started.
// An app with a shorter workspace file deadline is built once per deadline, on the same controller.
const running: {
  workspaceFilesAccess: ControllerWorkspaceFilesAccess | undefined;
  exclusiveReplacement: boolean;
} = { workspaceFilesAccess: undefined, exclusiveReplacement: false };
const deadlineApps = new Map<number, TenantReaderApp>();
let shared: Promise<SharedFixture> | undefined;

async function createFixture({
  workspaceFilesAccess,
  workspaceFileRequestTimeoutMs: deadline,
}: FixtureOptions): Promise<Fixture> {
  shared ??= createTenantReaderFixture<FixtureOverrides>({
    installationId,
    label: "workspace-files",
    administratorName: "Workspace file administrator",
    readerName: "Workspace file reader",
    administratorPermissions,
    computeDriver: {
      ...createDevelopmentComputeDriver(),
      id: "compute-workspace-files",
      implementation: "deterministic-test",
      requiresStoppedPredecessors: () => running.exclusiveReplacement,
    },
    secretDriver: createTestSecretDriver(),
    appOptions: (overrides) => ({
      // An app built with `workspaceFilesUnconfigured` has no workspace file access at all.
      ...(overrides.workspaceFilesUnconfigured === true
        ? {}
        : {
            workspaceFilesAccess: {
              read: (read: ControllerWorkspaceFileReadRequest) => {
                assert.ok(running.workspaceFilesAccess);
                return running.workspaceFilesAccess.read(read);
              },
              write: (write: ControllerWorkspaceFileWriteRequest) => {
                assert.ok(running.workspaceFilesAccess);
                return running.workspaceFilesAccess.write(write);
              },
            },
          }),
      ...(overrides.workspaceFileRequestTimeoutMs === undefined
        ? {}
        : { workspaceFileRequestTimeoutMs: overrides.workspaceFileRequestTimeoutMs }),
      publicOrigin,
    }),
  }).then(async (fixture) => {
    const result = await request(fixture.app, "/installation/bootstrap", {
      body: { name: "Workspace file test installation" },
    });
    assert.equal(result.response.status, 201);
    const { controller, state } = fixture;
    assert.ok(controller instanceof OpenClawController);
    validateNativeIAMState(state);
    for (const collection of Object.values(state)) {
      assert.ok(Array.isArray(collection) && !Object.isFrozen(collection));
    }
    return { ...fixture, controller };
  });
  const fixture = await shared;
  running.workspaceFilesAccess = workspaceFilesAccess;
  if (deadline !== undefined && !deadlineApps.has(deadline)) {
    const app = fixture.createApp(fixture.administrator, {
      workspaceFileRequestTimeoutMs: deadline,
    });
    deadlineApps.set(deadline, app);
  }
  return {
    ...fixture,
    app: deadline === undefined ? fixture.app : (deadlineApps.get(deadline) ?? fixture.app),
    firstAuditEvent: fixture.auditSink.events.length,
  };
}

// Replaces `object[key]` until the returned restore runs, at the latest when the case ends. An own
// property gets its value back; an inherited one (a prototype method) is uncovered again.
function replaceForCase<ObjectType extends object, Key extends keyof ObjectType>(
  context: TestContext,
  object: ObjectType,
  key: Key,
  value: ObjectType[Key],
) {
  const own = Object.getOwnPropertyDescriptor(object, key);
  object[key] = value;
  let restored = false;
  const restore = () => {
    if (restored) {
      return;
    }
    restored = true;
    if (own === undefined) {
      delete object[key];
    } else {
      Object.defineProperty(object, key, own);
    }
  };
  context.after(restore);
  return restore;
}

// Namespace names are unique in the shared app, so a case that runs again gets a new one.
let namespaces = 0;

async function createNamespace(fixture: Fixture, name: string) {
  namespaces += 1;
  const result = await request(fixture.app, "/namespaces", {
    body: { name: `${name} ${namespaces}` },
  });
  assert.equal(result.response.status, 201);
  const namespace = resourceOf(result);
  await fixture.controller.transact((unit) =>
    unit.namespaces.transitionNamespaceStatus(namespace.id, "provisioning", "ready"),
  );
  return namespace;
}

// `stage` is how far the Agent gets: "draft" (created, never deployed), "starting" (deploy
// accepted, no version active yet) or "active" (the default).
async function createAgent(
  fixture: Fixture,
  namespace: { id: string },
  name: string,
  { stage = "active" }: { stage?: "draft" | "starting" | "active" } = {},
) {
  const configuration = await request(fixture.app, `/namespaces/${namespace.id}/configurations`, {
    body: { kind: "agent", values: {} },
  });
  assert.equal(configuration.response.status, 201);
  const secret = await fixture.controller.createSecret(fixture.administrator.id, {
    namespaceId: namespace.id,
    name: `key-${name}`,
    value: "synthetic-workspace-model-key",
  });
  const created = await request(fixture.app, `/namespaces/${namespace.id}/agents`, {
    body: {
      name,
      configurationId: resourceOf(configuration).id,
      harnessAuth: { method: "api_key", source: secret.ref },
    },
  });
  assert.equal(created.response.status, 201);
  const createdAgent = resourceOf(created);
  // Workspace routes require an admitted Agent, with its own exact credential grant.
  const agent = await fixture.controller.getAgent(
    fixture.administrator.id,
    namespace.id,
    createdAgent.id,
  );
  fixture.state.identities.push({
    kind: "service_principal",
    id: agent.servicePrincipalId,
    namespaceId: namespace.id,
    agentId: agent.id,
  });
  fixture.state.roles.push({
    id: `model-${agent.id}`,
    permissions: [{ action: "operate", resourceKind: "secret" }],
  });
  bindRole(fixture.state, agent.servicePrincipalId, {
    id: `model-${agent.id}`,
    roleId: `model-${agent.id}`,
    namespaceId: namespace.id,
    resource: { kind: "secret", id: secret.id },
  });
  if (stage === "draft") {
    return { agent: createdAgent };
  }
  const deployed = await request(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${createdAgent.id}/deploy`,
    { method: "POST" },
  );
  assert.equal(deployed.response.status, 202);
  const revision = resourceOf(deployed);
  if (stage === "starting") {
    return { agent: createdAgent, revision };
  }
  await fixture.controller.transact((unit) =>
    unit.agents.compareAndSetActiveRevision(namespace.id, createdAgent.id, undefined, revision.id),
  );
  return { agent: createdAgent, revision };
}

// A workspace file PUT from the public origin, with any other request options.
function put(
  app: ControllerApp,
  path: string,
  body: unknown,
  { headers = {}, ...options }: TenantRequestOptions = {},
) {
  return request(app, path, {
    ...options,
    method: "PUT",
    headers: { origin: publicOrigin, ...headers },
    body,
  });
}

function fileAudits(fixture: Fixture) {
  return fixture.auditSink.events
    .slice(fixture.firstAuditEvent)
    .filter((event) => event.action.startsWith("openclaw.agents.workspace.files."));
}

test("Agent workspace file routes read and replace fixed files through the selected active Agent", async () => {
  const reads: ControllerWorkspaceFileReadRequest[] = [];
  const writes: ControllerWorkspaceFileWriteRequest[] = [];
  const workspaceFilesAccess: ControllerWorkspaceFilesAccess = {
    async read(read) {
      reads.push(read);
      assert.equal(read.signal.aborted, false);
      assert.ok(read.deadline instanceof Date);
      return {
        status: "ok",
        file: { name: read.filename, content: `content from ${read.revision.agentId}\n` },
      };
    },
    async write(write) {
      writes.push(write);
      assert.equal(write.signal.aborted, false);
      assert.ok(write.deadline instanceof Date);
      return { status: "ok", file: { name: write.filename, size: 100_000 } };
    },
  };
  const fixture = await createFixture({ workspaceFilesAccess });
  const namespace = await createNamespace(fixture, "Workspace file tenant");
  const first = await createAgent(fixture, namespace, "First workspace Agent");
  const second = await createAgent(fixture, namespace, "Second workspace Agent");

  const read = await request(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${second.agent.id}/workspace/files/USER.md`,
  );
  assert.equal(read.response.status, 200);
  assert.deepEqual(read.payload.data, {
    name: "USER.md",
    content: `content from ${second.agent.id}\n`,
  });

  const write = await put(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${second.agent.id}/workspace/files/SOUL.md`,
    { content: "new soul\n" },
  );
  assert.equal(write.response.status, 200);
  assert.deepEqual(write.payload.data, { name: "SOUL.md", size: 9 });

  assert.equal(reads.length, 1);
  assert.ok(reads[0]);
  assert.ok(second.revision);
  assert.equal(reads[0].revision.id, second.revision.id);
  assert.equal(reads[0].revision.agentId, second.agent.id);
  assert.equal(reads[0].filename, "USER.md");
  assert.equal(writes.length, 1);
  assert.ok(writes[0]);
  assert.equal(writes[0].revision.id, second.revision.id);
  assert.equal(writes[0].revision.agentId, second.agent.id);
  assert.equal(writes[0].filename, "SOUL.md");
  assert.equal(writes[0].content, "new soul\n");
  assert.notEqual(reads[0].revision.agentId, first.agent.id);

  const audits = fileAudits(fixture);
  assert.deepEqual(
    audits.map(({ action, outcome, reasonCode, resource, authorization, details }) => ({
      action,
      outcome,
      reasonCode,
      resource,
      authorizationAction: authorization?.action,
      workspaceFileName: details?.workspaceFileName,
    })),
    [
      {
        action: "openclaw.agents.workspace.files.write",
        outcome: "success",
        reasonCode: undefined,
        resource: { kind: "agent", id: second.agent.id, namespaceId: namespace.id },
        authorizationAction: "operate",
        workspaceFileName: "SOUL.md",
      },
    ],
  );
  assert.equal(JSON.stringify(audits).includes("content from"), false);
  assert.equal(JSON.stringify(audits).includes("new soul"), false);
});

test("workspace files remain available until an exclusive deployment starts stopping the predecessor", async (t) => {
  const attempts: string[] = [];
  const fixture = await createFixture({
    workspaceFilesAccess: {
      async read({ revision }) {
        attempts.push(revision.id);
        return { status: "missing" };
      },
      async write({ revision, filename }) {
        attempts.push(revision.id);
        return { status: "ok", file: { name: filename } };
      },
    },
  });
  const ns = await createNamespace(fixture, "Workspace handoff");
  const { agent, revision } = await createAgent(fixture, ns, "Workspace predecessor");
  assert.ok(revision);
  const base = `/namespaces/${ns.id}/agents/${agent.id}`;
  const path = `${base}/workspace/files/USER.md`;

  // A non-exclusive successor shares no stop boundary with the serving revision.
  const deploy = () => request(fixture.app, `${base}/deploy`, { method: "POST" });
  assert.equal((await deploy()).response.status, 202);
  assert.equal((await request(fixture.app, path)).response.status, 404);

  // The successor is now seen by an exclusive Driver, as for an older deployment
  // admitted before stop boundaries were recorded.
  replaceForCase(t, running, "exclusiveReplacement", true);
  const legacy = await request(fixture.app, path);
  assert.equal(legacy.response.status, 503);
  assert.equal(errorOf(legacy).code, "DEPENDENCY_UNAVAILABLE");
  assert.deepEqual(attempts, [revision.id]);

  // A distinct Agent's first exclusive replacement records pre-stop at admission.
  const next = await createAgent(fixture, ns, "Exclusive workspace");
  assert.ok(next.revision);
  const nextBase = `/namespaces/${ns.id}/agents/${next.agent.id}`;
  const nextPath = `${nextBase}/workspace/files/USER.md`;
  const deployed = await request(fixture.app, `${nextBase}/deploy`, { method: "POST" });
  assert.equal(deployed.response.status, 202);
  const successor = resourceOf(deployed);
  const predecessor = next.revision.id;
  assert.equal((await request(fixture.app, nextPath)).response.status, 404);
  assert.equal((await put(fixture.app, nextPath, { content: "pre-stop" })).response.status, 200);

  await fixture.controller.transact((unit) =>
    unit.agents.recordPredecessorReplacement(ns.id, next.agent.id, {
      predecessorRevisionId: predecessor,
      candidateRevisionId: successor.id,
      phase: "stopping",
    }),
  );
  for (const refused of [
    await request(fixture.app, nextPath),
    await put(fixture.app, nextPath, { content: "during stop" }),
  ]) {
    assert.equal(refused.response.status, 503);
    assert.equal(errorOf(refused).code, "DEPENDENCY_UNAVAILABLE");
  }
  assert.deepEqual(attempts, [revision.id, predecessor, predecessor]);
  assert.equal(fileAudits(fixture).at(-1)?.reasonCode, "DEPENDENCY_UNAVAILABLE");

  await fixture.controller.transact((unit) =>
    unit.agents.compareAndSetActiveRevision(ns.id, next.agent.id, predecessor, successor.id),
  );
  const missing = await request(fixture.app, nextPath);
  assert.equal(missing.response.status, 404);
  assert.equal(errorOf(missing).message, "The requested workspace file was not found.");
  assert.equal(attempts.at(-1), successor.id);
});

test("Agent workspace file routes enforce read and operate permissions separately", async (context) => {
  const workspaceFilesAccess: ControllerWorkspaceFilesAccess = {
    async read(read) {
      return { status: "ok", file: { name: read.filename, content: "readable\n" } };
    },
    async write() {
      throw new Error("read-only caller must not reach workspace file write");
    },
  };
  const fixture = await createFixture({ workspaceFilesAccess });
  const namespace = await createNamespace(fixture, "Reader tenant");
  const { agent } = await createAgent(fixture, namespace, "Reader visible Agent");
  // The reader's tenant A grant names the first Namespace any case created; read this one, and
  // leave the shared grant as it was for the next case.
  for (const grant of [...fixture.state.roles, ...fixture.state.bindings]) {
    if (["role-tenant-a-reader", "binding-tenant-a-reader"].includes(grant.id)) {
      replaceForCase(context, grant, "namespaceId", namespace.id);
    }
  }
  const session = fixture.session(fixture.tenantAReader);
  assert.ok(session);

  const readable = await request(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/AGENTS.md`,
    { session },
  );
  assert.equal(readable.response.status, 200);
  assert.deepEqual(readable.payload.data, { name: "AGENTS.md", content: "readable\n" });

  const denied = await put(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/AGENTS.md`,
    { content: "cannot write\n" },
    { session },
  );
  assert.equal(denied.response.status, 403);
  assert.equal(errorOf(denied).code, "FORBIDDEN");
  assert.equal(fixture.auditSink.events.at(-1)?.kind, "authorization_denial");
  assert.equal(fixture.auditSink.events.at(-1)?.authorization?.action, "operate");
  assert.deepEqual(fixture.auditSink.events.at(-1)?.resource, {
    kind: "agent",
    id: agent.id,
    namespaceId: namespace.id,
  });
});

test("Agent workspace file routes authorize the caller before reporting unconfigured file access", async (context) => {
  const fixture = await createFixture({ workspaceFilesAccess: undefined });
  const namespace = await createNamespace(fixture, "Unconfigured tenant");
  const { agent } = await createAgent(fixture, namespace, "Unconfigured files Agent");
  // The same controller and sessions, but no workspace file access configured.
  const unconfigured = fixture.createApp(fixture.administrator, {
    workspaceFilesUnconfigured: true,
  });
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/AGENTS.md`;
  const session = fixture.session(fixture.tenantAReader);
  assert.ok(session);
  const assertDenied = (result: RequestResult, action: "read" | "operate") => {
    assert.equal(result.response.status, 403);
    assert.equal(errorOf(result).code, "FORBIDDEN");
    assert.equal(fixture.auditSink.events.at(-1)?.kind, "authorization_denial");
    assert.equal(fixture.auditSink.events.at(-1)?.authorization?.action, action);
  };
  const assertUnavailable = (result: RequestResult) => {
    assert.equal(result.response.status, 503);
    assert.equal(errorOf(result).code, "DEPENDENCY_UNAVAILABLE");
  };

  // A caller with no grant on this Agent gets the refusal it would get on a configured
  // Installation, not a 503 that answers before its authorization (finding 2584).
  assertDenied(await request(unconfigured, path, { session }), "read");
  // With Agent read, the read reaches the missing file access; a write still needs operate.
  for (const grant of [...fixture.state.roles, ...fixture.state.bindings]) {
    if (["role-tenant-a-reader", "binding-tenant-a-reader"].includes(grant.id)) {
      replaceForCase(context, grant, "namespaceId", namespace.id);
    }
  }
  assertUnavailable(await request(unconfigured, path, { session }));
  assertDenied(
    await put(unconfigured, path, { content: "cannot write\n" }, { session }),
    "operate",
  );
  // An authorized caller still gets 503 for both. The two refusals are the only file audits.
  assertUnavailable(await request(unconfigured, path));
  assertUnavailable(await put(unconfigured, path, { content: "unconfigured\n" }));
  assert.deepEqual(
    fileAudits(fixture).map((event) => event.kind),
    ["authorization_denial", "authorization_denial"],
  );
});

// An Agent with no running version has no workspace to reach: a lifecycle state the caller can
// change, so the answer names it and the next step instead of a retryable 503 (finding D768). It
// comes after the Agent grant, as the 503 for unconfigured access does (finding 2584).
test("Agent workspace file routes name an Agent with no running version after its grant", async (context) => {
  const workspaceFilesAccess: ControllerWorkspaceFilesAccess = {
    async read() {
      throw new Error("an Agent with no running version must not reach workspace file read");
    },
    async write() {
      throw new Error("an Agent with no running version must not reach workspace file write");
    },
  };
  const fixture = await createFixture({ workspaceFilesAccess });
  const namespace = await createNamespace(fixture, "No running version");
  const { agent: draft } = await createAgent(fixture, namespace, "Never deployed", {
    stage: "draft",
  });
  const { agent: starting } = await createAgent(fixture, namespace, "Still starting", {
    stage: "starting",
  });
  const session = fixture.session(fixture.tenantAReader);
  assert.ok(session);
  const path = (agent: { id: string }) =>
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/AGENTS.md`;
  const assertConflict = (result: RequestResult, message: string) => {
    assert.equal(result.response.status, 409);
    assert.equal(errorOf(result).code, "RESOURCE_CONFLICT");
    assert.equal(errorOf(result).message, message);
  };

  // A caller with no grant on the draft gets its refusal, not the draft's state.
  const denied = await request(fixture.app, path(draft), { session });
  assert.equal(denied.response.status, 403);
  assert.equal(errorOf(denied).code, "FORBIDDEN");
  for (const grant of [...fixture.state.roles, ...fixture.state.bindings]) {
    if (["role-tenant-a-reader", "binding-tenant-a-reader"].includes(grant.id)) {
      replaceForCase(context, grant, "namespaceId", namespace.id);
    }
  }
  // With Agent read the reader learns the draft's state; a write still needs operate first.
  assertConflict(
    await request(fixture.app, path(draft), { session }),
    workspaceWithoutRunningVersion(draft.id),
  );
  const writeDenied = await put(fixture.app, path(draft), { content: "x\n" }, { session });
  assert.equal(writeDenied.response.status, 403);
  // An operator gets the same answer for a write, and one naming the wait for a deployment that
  // has not activated a version yet.
  assertConflict(
    await put(fixture.app, path(draft), { content: "x\n" }),
    workspaceWithoutRunningVersion(draft.id),
  );
  for (const result of [
    await request(fixture.app, path(starting)),
    await put(fixture.app, path(starting), { content: "x\n" }),
  ]) {
    assertConflict(result, workspaceVersionStarting(starting.id));
  }
  // Only the two refused callers are audited: the state answers record no file outcome.
  assert.deepEqual(
    fileAudits(fixture).map((event) => event.kind),
    ["authorization_denial", "authorization_denial"],
  );
});

test("Agent workspace file routes reject invalid names, bodies, and cross-site writes before provider access", async () => {
  const calls: (
    ["read", ControllerWorkspaceFileReadRequest] | ["write", ControllerWorkspaceFileWriteRequest]
  )[] = [];
  const fixture = await createFixture({
    workspaceFilesAccess: {
      async read(read) {
        calls.push(["read", read]);
        return { status: "ok", file: { name: read.filename, content: "" } };
      },
      async write(write) {
        calls.push(["write", write]);
        return { status: "ok", file: { name: write.filename, size: 0 } };
      },
    },
  });
  const namespace = await createNamespace(fixture, "Validation tenant");
  const { agent } = await createAgent(fixture, namespace, "Validated Agent");
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files`;

  const invalidName = await request(fixture.app, `${path}/README.md`);
  assert.equal(invalidName.response.status, 400);
  assert.equal(errorOf(invalidName).code, "INVALID_REQUEST");

  const crossSite = await put(
    fixture.app,
    `${path}/USER.md`,
    { content: "blocked\n" },
    { headers: { "sec-fetch-site": "cross-site" } },
  );
  assert.equal(crossSite.response.status, 403);
  assert.equal(errorOf(crossSite).code, "FORBIDDEN");
  // Session admission refuses cross-site writes too; for reads the route's own check is the
  // only one, so a cross-site page cannot read Agent files with the browser's credentials.
  for (const site of ["cross-site", "Cross-Site"]) {
    const crossSiteRead = await request(fixture.app, `${path}/USER.md`, {
      headers: { "sec-fetch-site": site },
    });
    assert.equal(crossSiteRead.response.status, 403, site);
    assert.equal(errorOf(crossSiteRead).code, "FORBIDDEN", site);
  }

  const missingContent = await put(fixture.app, `${path}/USER.md`, {});
  assert.equal(missingContent.response.status, 400);

  const unknownField = await put(fixture.app, `${path}/USER.md`, {
    content: "ok\n",
    agentId: "caller-selected-native-id",
  });
  assert.equal(unknownField.response.status, 400);

  const nul = await put(fixture.app, `${path}/USER.md`, { content: "bad\u0000value" });
  assert.equal(nul.response.status, 400);
  assert.deepEqual(errorOf(nul).details, [{ path: "/content", code: "INVALID_FORMAT" }]);

  const unpairedSurrogate = await put(
    fixture.app,
    `${path}/USER.md`,
    String.raw`{"content":"\ud800"}`,
  );
  assert.equal(unpairedSurrogate.response.status, 400);
  assert.deepEqual(errorOf(unpairedSurrogate).details, [
    { path: "/content", code: "INVALID_VALUE" },
  ]);

  const tooLong = await put(fixture.app, `${path}/USER.md`, { content: "x".repeat(16 * 1024 + 1) });
  assert.equal(tooLong.response.status, 400);
  const details = errorOf(tooLong).details;
  assert.ok(Array.isArray(details));
  assert.equal(
    details.some((detail: unknown) => record(detail).code === "TOO_LONG"),
    true,
  );

  // 16 KiB of content, every byte a six-byte escape, then whitespace: one byte over the limit.
  const escapedMaximum = `{"content":"${String.raw`\u0061`.repeat(16 * 1024)}"}`;
  const encodedTooLarge = await put(
    fixture.app,
    `${path}/USER.md`,
    escapedMaximum + " ".repeat(6 * 16 * 1024 + 1024 + 1 - escapedMaximum.length),
  );
  assert.equal(encodedTooLarge.response.status, 413);
  assert.equal(errorOf(encodedTooLarge).code, "PAYLOAD_TOO_LARGE");
  assert.deepEqual(calls, []);
});

test("Agent workspace file PUT admits 16 KiB of content in any JSON encoding", async () => {
  const writes: string[] = [];
  const fixture = await createFixture({
    workspaceFilesAccess: {
      async read(read) {
        return { status: "ok", file: { name: read.filename, content: "" } };
      },
      async write(write) {
        writes.push(write.content);
        return { status: "ok", file: { name: write.filename, size: 0 } };
      },
    },
  });
  const namespace = await createNamespace(fixture, "Encoded content tenant");
  const { agent } = await createAgent(fixture, namespace, "Encoded content Agent");
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/USER.md`;
  const escape = (character: string) =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
  const cases: [string, string, ((character: string) => string) | undefined][] = [
    // JSON.stringify writes each control character as a six-byte escape: a 98 KB body.
    ["U+0001 control characters", "\u0001".repeat(16 * 1024), undefined],
    // ASCII-only JSON (Python's json.dumps default) writes each two-byte letter in six bytes.
    ["ASCII-escaped two-byte letters", "\u00e9".repeat(8 * 1024), escape],
    ["ASCII letters, every one escaped", "a".repeat(16 * 1024), escape],
  ];
  for (const [label, content, escapeAll] of cases) {
    assert.equal(Buffer.byteLength(content, "utf8"), 16 * 1024, label);
    const body =
      escapeAll === undefined
        ? { content }
        : `{"content":"${[...content].map((character) => escapeAll(character)).join("")}"}`;
    const write = await put(fixture.app, path, body);
    assert.equal(write.response.status, 200, `${label}: ${JSON.stringify(write.payload)}`);
    assert.equal(writes.at(-1), content, label);
  }
  assert.equal(writes.length, cases.length);
});

test("Agent workspace file routes map provider file states without leaking content in audit", async () => {
  const fixture = await createFixture({
    workspaceFilesAccess: {
      async read(read) {
        if (read.filename === "SOUL.md") {
          return { status: "missing" };
        }
        if (read.filename === "USER.md") {
          throw new AuthorizationDeniedError();
        }
        if (read.filename === "AGENTS.md") {
          // One byte over the content limit: OCC refuses it rather than relaying it.
          return {
            status: "ok",
            file: { name: read.filename, content: "x".repeat(16 * 1024 + 1) },
          };
        }
        return { status: "unavailable" };
      },
      async write(write) {
        if (write.filename === "IDENTITY.md") {
          throw Object.assign(new Error("provider error"), { name: "AuthorizationDeniedError" });
        }
        return { status: write.filename === "SOUL.md" ? "missing" : "unavailable" };
      },
    },
  });
  const namespace = await createNamespace(fixture, "Provider state tenant");
  const { agent } = await createAgent(fixture, namespace, "Provider state Agent");

  const missing = await request(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/SOUL.md`,
  );
  assert.equal(missing.response.status, 404);
  assert.equal(errorOf(missing).code, "NOT_FOUND");

  const readUnavailable = await request(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/IDENTITY.md`,
  );
  assert.equal(readUnavailable.response.status, 503);
  assert.equal(errorOf(readUnavailable).code, "DEPENDENCY_UNAVAILABLE");

  const oversized = await request(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/AGENTS.md`,
  );
  assert.equal(oversized.response.status, 503);
  assert.equal(errorOf(oversized).code, "DEPENDENCY_UNAVAILABLE");

  const writeUnavailable = await put(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/USER.md`,
    { content: "secret-ish replacement\n" },
  );
  assert.equal(writeUnavailable.response.status, 503);
  assert.equal(errorOf(writeUnavailable).code, "DEPENDENCY_UNAVAILABLE");

  const writeMissing = await put(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/SOUL.md`,
    { content: "secret-ish soul\n" },
  );
  assert.equal(writeMissing.response.status, 404);
  assert.equal(errorOf(writeMissing).code, "NOT_FOUND");

  // Neither a provider-thrown denial nor its name alone is an OCC IAM decision.
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files`;
  const providerRead = await request(fixture.app, `${path}/USER.md`);
  const providerWrite = await put(fixture.app, `${path}/IDENTITY.md`, { content: "unused" });
  for (const result of [providerRead, providerWrite]) {
    assert.equal(result.response.status, 503);
    assert.equal(errorOf(result).code, "DEPENDENCY_UNAVAILABLE");
  }

  const audits = fileAudits(fixture);
  assert.equal(JSON.stringify(audits).includes("secret-ish"), false);
  assert.deepEqual(
    audits.map(({ action, outcome, reasonCode, details }) => [
      action,
      outcome,
      reasonCode,
      details?.workspaceFileName,
    ]),
    [
      ["openclaw.agents.workspace.files.write", "failure", "DEPENDENCY_UNAVAILABLE", "USER.md"],
      ["openclaw.agents.workspace.files.write", "failure", "FILE_MISSING", "SOUL.md"],
      ["openclaw.agents.workspace.files.write", "failure", "DEPENDENCY_UNAVAILABLE", "IDENTITY.md"],
    ],
  );
});

interface WorkspaceGatewayPeer {
  on(event: "message", handler: (data: Buffer) => void): void;
  send(data: string, callback?: (error?: Error) => void): void;
  terminate(): void;
}

test("Agent workspace file reads reject missing Gateway replies naming the wrong file", async (context) => {
  const directory = await temporaryDirectory(context, "openclaw-workspace-gateway-");
  const { key, cert } = await selfSigned(directory);
  const previous = getCACertificates("default");
  setDefaultCACertificates([...previous, cert]);
  context.after(() => setDefaultCACertificates(previous));

  const server = createServer({ key, cert });
  const controllerRequire = createRequire(
    new URL("../../apps/controller/package.json", import.meta.url),
  );
  const { WebSocketServer } = createRequire(controllerRequire.resolve("@openclaw/gateway-client"))(
    "ws",
  ) as {
    WebSocketServer: new (options: { server: typeof server }) => {
      clients: Set<WorkspaceGatewayPeer>;
      on(event: "connection", handler: (peer: WorkspaceGatewayPeer) => void): void;
      close(callback: (error?: Error) => void): void;
    };
  };
  const peers = new WebSocketServer({ server });
  context.after(async () => {
    for (const peer of peers.clients) {
      peer.terminate();
    }
    await new Promise<void>((resolve, reject) => {
      peers.close((error) => (error ? reject(error) : resolve()));
    });
  });

  let fileReply: object;
  const repliedTo: unknown[] = [];
  peers.on("connection", (peer) => {
    peer.on("message", (data) => {
      const frame = record(JSON.parse(data.toString()));
      assert.equal(frame.type, "req");
      assert.equal(typeof frame.id, "string");
      if (frame.method === "connect") {
        peer.send(
          JSON.stringify({
            type: "res",
            id: frame.id,
            ok: true,
            payload: {
              type: "hello-ok",
              protocol: 4,
              server: { version: "test", connId: "workspace-files" },
              features: { methods: ["agents.files.get"], events: [] },
              snapshot: {},
              auth: { role: "operator", scopes: ["operator.read"] },
              policy: { maxPayload: 1048576, maxBufferedBytes: 1048576, tickIntervalMs: 30000 },
            },
          }),
        );
        return;
      }
      assert.equal(frame.method, "agents.files.get");
      peer.send(
        JSON.stringify({ type: "res", id: frame.id, ok: true, payload: fileReply }),
        (error) => {
          assert.ifError(error);
          repliedTo.push(frame.params);
        },
      );
    });
    peer.send(
      JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: "workspace-file-fixture", ts: Date.now() },
      }),
    );
  });

  const port = await listen(context, server);
  const fixture = await createFixture({
    workspaceFilesAccess: createNativeWorkspaceFilesAccess(() => ({
      url: `wss://127.0.0.1:${port}`,
      nativeAgentId: "main",
      apiKey: "workspace-file-test-key",
    })),
  });
  const namespace = await createNamespace(fixture, "Native workspace file tenant");
  const { agent } = await createAgent(fixture, namespace, "Native workspace file Agent");
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/USER.md`;

  const cases = [
    ["legacy envelope missing", { missing: true }, 404],
    ["legacy nested missing", { file: { missing: true } }, 404],
    ["named envelope missing", { name: "USER.md", missing: true }, 404],
    ["named nested missing", { file: { name: "USER.md", missing: true } }, 404],
    ["mismatched envelope name", { name: "SOUL.md", missing: true }, 503],
    ["mismatched nested name", { file: { name: "SOUL.md", missing: true } }, 503],
    [
      "outer missing with a mismatched nested name",
      { missing: true, file: { name: "SOUL.md" } },
      503,
    ],
    ["mismatched nonmissing name", { file: { name: "SOUL.md", content: "" } }, 503],
    ["empty file", { file: { name: "USER.md", content: "", size: 0, missing: false } }, 200],
  ] as const;
  for (const [label, payload, status] of cases) {
    await context.test(label, async () => {
      fileReply = payload;
      const firstReply = repliedTo.length;
      const result = await request(fixture.app, path);
      // A transport error can also yield 503. Require the peer to send a successful
      // response to exactly the requested file RPC in each case.
      assert.deepEqual(repliedTo.slice(firstReply), [{ agentId: "main", name: "USER.md" }]);
      assert.equal(result.response.status, status);
      if (status === 200) {
        assert.deepEqual(result.payload.data, { name: "USER.md", content: "" });
      } else {
        assert.equal(errorOf(result).code, status === 404 ? "NOT_FOUND" : "DEPENDENCY_UNAVAILABLE");
      }
    });
  }
});

test("Agent workspace file reads refuse provider content OCC would not accept in a write", async () => {
  let content: string;
  const fixture = await createFixture({
    workspaceFilesAccess: {
      async read(read) {
        return { status: "ok", file: { name: read.filename, content } };
      },
      async write() {
        throw new Error("not used");
      },
    },
  });
  const namespace = await createNamespace(fixture, "Unstorable read tenant");
  const { agent } = await createAgent(fixture, namespace, "Unstorable read Agent");
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/AGENTS.md`;
  for (const refused of ["before\u0000after", "lone \ud800 surrogate"]) {
    content = refused;
    const result = await request(fixture.app, path);
    assert.equal(result.response.status, 503, JSON.stringify(refused));
    assert.equal(errorOf(result).code, "DEPENDENCY_UNAVAILABLE");
  }
  content = "paired \ud83d\ude00 emoji\n";
  const accepted = await request(fixture.app, path);
  assert.equal(accepted.response.status, 200);
  assert.equal(record(accepted.payload.data).content, content);
});

test("Agent workspace file writes report an unknown outcome when the success audit fails", async (context) => {
  const writes: ControllerWorkspaceFileWriteRequest[] = [];
  const workspaceFilesAccess: ControllerWorkspaceFilesAccess = {
    async read() {
      throw new Error("not used");
    },
    async write(write) {
      writes.push(write);
      return { status: "ok", file: { name: write.filename, content: write.content } };
    },
  };
  const fixture = await createFixture({ workspaceFilesAccess });
  const namespace = await createNamespace(fixture, "Unaudited write tenant");
  const { agent } = await createAgent(fixture, namespace, "Unaudited write Agent");
  const append = fixture.auditSink.append.bind(fixture.auditSink);
  replaceForCase(context, fixture.auditSink, "append", async (event) => {
    if (event.action === "openclaw.agents.workspace.files.write") {
      throw new Error("audit store unavailable");
    }
    await append(event);
  });

  const result = await put(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/USER.md`,
    { content: "written once\n" },
  );
  // The provider wrote the file, but without its audit record OCC cannot report success.
  assert.equal(result.response.status, 503);
  assert.equal(errorOf(result).code, "UNKNOWN_OUTCOME");
  assert.equal(
    errorOf(result).message,
    "The workspace file was written, but its final audit outcome could not be persisted.",
  );
  assert.equal(writes.length, 1);
});

// Exercise an uncertain write together with a stalled audit sink. The provider is
// simulated here; this test does not perform or verify a real gateway file write.
test("Agent workspace file unknown outcomes stay bounded when audit persistence stalls", async (context) => {
  const writes: ControllerWorkspaceFileWriteRequest[] = [];
  const fixture = await createFixture({
    workspaceFilesAccess: {
      async read() {
        throw new Error("not used");
      },
      async write(write) {
        writes.push(write);
        // Model a dispatched write whose acknowledgement was lost: it may have succeeded.
        throw new ControllerWorkspaceFileUnknownOutcomeError("workspace write sent before timeout");
      },
    },
    workspaceFileRequestTimeoutMs: 20,
  });
  const namespace = await createNamespace(fixture, "Unknown write tenant");
  const { agent } = await createAgent(fixture, namespace, "Unknown write Agent");
  const append = fixture.auditSink.append.bind(fixture.auditSink);
  replaceForCase(context, fixture.auditSink, "append", async (event) => {
    // Stall before storing the event, so the API must bound its audit attempt too.
    if (event.action === "openclaw.agents.workspace.files.write") {
      await new Promise(() => {});
    }
    await append(event);
  });

  const startedAt = Date.now();
  const result = await put(
    fixture.app,
    `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/USER.md`,
    { content: "sent once\n" },
  );
  const elapsedMs = Date.now() - startedAt;

  // Report uncertainty rather than claiming success or a definite write failure.
  assert.equal(result.response.status, 503);
  assert.equal(errorOf(result).code, "UNKNOWN_OUTCOME");
  // The 20 ms deadline must release the request; 2 seconds allows scheduling slack.
  assert.ok(
    elapsedMs < 2_000,
    `expected stalled audit to be deadline-bounded, took ${elapsedMs}ms`,
  );
  // OCC must not replay a mutation that may already have succeeded.
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.content, "sent once\n");
  // Error responses must not echo operator-supplied file contents.
  assert.equal(JSON.stringify(result.payload).includes("sent once"), false);
});

test("a workspace denial keeps its audit when connection cleanup outlasts the deadline", async () => {
  const denied: string[] = [];
  async function denyThenHold(
    input: ControllerWorkspaceFileReadRequest,
    action: "read" | "operate",
  ): Promise<never> {
    const restriction = restrict(fixture.state, action, "agent", {
      namespaceId: namespace.id,
      resourceId: agent.id,
    });
    try {
      assert.equal(await input.isRevisionCurrent?.(), false);
      denied.push(action);
    } finally {
      liftRestriction(fixture.state, restriction);
    }
    // The RPC was refused. Model a connection whose cleanup has not finished when the timer fires.
    return new Promise<never>(() => {});
  }
  const fixture = await createFixture({
    workspaceFilesAccess: {
      read: (input) => denyThenHold(input, "read"),
      write: (input) => denyThenHold(input, "operate"),
    },
    workspaceFileRequestTimeoutMs: 250,
  });
  const namespace = await createNamespace(fixture, "Delayed workspace cleanup");
  const { agent } = await createAgent(fixture, namespace, "Workspace cleanup");
  const path = `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/USER.md`;
  for (const action of ["read", "operate"] as const) {
    const reply =
      action === "read"
        ? await request(fixture.app, path)
        : await put(fixture.app, path, { content: "unused" });
    assert.equal(reply.response.status, 403);
    const events = fixture.auditSink.events.filter(
      (event) =>
        event.requestId === reply.response.headers.get("x-request-id") &&
        event.action.startsWith("openclaw.agents.workspace.files."),
    );
    assert.equal(events.length, 1);
    assert.equal(events[0]?.kind, "authorization_denial");
    assert.equal(events[0]?.authorization?.action, action);
  }
  assert.deepEqual(denied, ["read", "operate"]);
});

test("Agent workspace file requests are bounded before and during provider access", async (context) => {
  const preAccess = await createFixture({
    workspaceFilesAccess: {
      async read() {
        throw new Error("active revision lookup should time out before provider read");
      },
      async write() {
        throw new Error("not used");
      },
    },
    workspaceFileRequestTimeoutMs: 20,
  });
  const preNamespace = await createNamespace(preAccess, "Pre-access deadline tenant");
  const preAgent = await createAgent(preAccess, preNamespace, "Pre-access deadline Agent");
  const restoreLookup = replaceForCase(
    context,
    preAccess.controller,
    "getWorkspaceFileRevision",
    async () => new Promise(() => {}),
  );

  const startedBeforeRead = Date.now();
  const read = await request(
    preAccess.app,
    `/namespaces/${preNamespace.id}/agents/${preAgent.agent.id}/workspace/files/AGENTS.md`,
  );
  const readElapsedMs = Date.now() - startedBeforeRead;
  // The provider half needs the real lookup back.
  restoreLookup();
  assert.equal(read.response.status, 503);
  assert.equal(errorOf(read).code, "DEPENDENCY_UNAVAILABLE");
  assert.ok(readElapsedMs < 2_000, `expected pre-access deadline, took ${readElapsedMs}ms`);
  assert.deepEqual(fileAudits(preAccess), []);

  const writes: ControllerWorkspaceFileWriteRequest[] = [];
  const providerAccess = await createFixture({
    workspaceFilesAccess: {
      async read() {
        throw new Error("not used");
      },
      async write(write) {
        writes.push(write);
        return new Promise<never>(() => {});
      },
    },
    workspaceFileRequestTimeoutMs: 20,
  });
  const providerNamespace = await createNamespace(providerAccess, "Provider deadline tenant");
  const providerAgent = await createAgent(
    providerAccess,
    providerNamespace,
    "Provider deadline Agent",
  );

  const appendAfterTimeout = providerAccess.auditSink.append.bind(providerAccess.auditSink);
  replaceForCase(context, providerAccess.auditSink, "append", async (event) => {
    await appendAfterTimeout(event);
    if (event.action === "openclaw.agents.workspace.files.write") {
      throw new Error("Audit acknowledgement failed after the request deadline.");
    }
  });

  const startedBeforeWrite = Date.now();
  const write = await put(
    providerAccess.app,
    `/namespaces/${providerNamespace.id}/agents/${providerAgent.agent.id}/workspace/files/USER.md`,
    { content: "deadline write\n" },
  );
  const writeElapsedMs = Date.now() - startedBeforeWrite;
  assert.equal(write.response.status, 503);
  assert.equal(errorOf(write).code, "UNKNOWN_OUTCOME");
  assert.ok(writeElapsedMs < 2_000, `expected provider deadline, took ${writeElapsedMs}ms`);
  assert.equal(writes.length, 1);
  assert.equal(writes[0]?.signal.aborted, true);
  assert.deepEqual(
    fileAudits(providerAccess).map(({ outcome, reasonCode, details }) => [
      outcome,
      reasonCode,
      details?.workspaceFileName,
    ]),
    [["failure", "UNKNOWN_OUTCOME", "USER.md"]],
  );
});

test(
  "Agent workspace file PUT refuses a response closed during IAM lookup",
  { timeout: 30_000 },
  async (context) => {
    const writes: ControllerWorkspaceFileWriteRequest[] = [];
    const fixture = await createFixture({
      workspaceFilesAccess: {
        async read() {
          throw new Error("not used");
        },
        async write(write) {
          writes.push(write);
          return {
            status: "ok",
            file: { name: write.filename, size: Buffer.byteLength(write.content, "utf8") },
          };
        },
      },
    });
    const namespace = await createNamespace(fixture, "Early disconnect tenant");
    const { agent } = await createAgent(fixture, namespace, "Early disconnect Agent");
    const path = `/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/USER.md`;
    const body = { content: "connected write\n" };
    const { promise: lookupEntered, resolve: enteredLookup } = Promise.withResolvers<void>();
    const { promise: lookupReleased, resolve: releaseLookup } = Promise.withResolvers<void>();
    const { promise: identityResolved, resolve: resolvedIdentity } = Promise.withResolvers<
      string | undefined
    >();
    const { promise: responseClosed, resolve: closedResponse } = Promise.withResolvers<{
      requestAborted: boolean;
      responseDestroyed: boolean;
      responseEnded: boolean;
      replySent: boolean;
    }>();
    const { promise: responseHandled, resolve: handledResponse } = Promise.withResolvers<{
      statusCode: number;
      payload: unknown;
    }>();
    let holdNextLookup = false;
    let disconnectedRequestId: string | undefined;
    const iam = fixture.controller.selectedDriver("iam");
    const lookupIdentity = iam.lookupIdentity.bind(iam);
    replaceForCase(context, iam, "lookupIdentity", async (input) => {
      if (!holdNextLookup) {
        return lookupIdentity(input);
      }
      holdNextLookup = false;
      enteredLookup();
      await lookupReleased;
      const identity = await lookupIdentity(input);
      resolvedIdentity(identity?.id);
      return identity;
    });

    const app = fixture.createApp(fixture.administrator, {}, createFastifyApp);
    const controller = new AbortController();
    context.after(async () => {
      releaseLookup();
      controller.abort();
      await app.close();
    });
    app.addHook("preHandler", async (request, reply) => {
      if (request.method === "PUT" && request.url === path && disconnectedRequestId === undefined) {
        // Fastify has parsed and validated the complete body before the real IAM lookup waits.
        assert.deepEqual(request.body, body);
        assert.equal(request.raw.complete, true);
        disconnectedRequestId = request.id;
        holdNextLookup = true;
        reply.raw.once("close", () => {
          closedResponse({
            requestAborted: request.raw.aborted,
            responseDestroyed: reply.raw.destroyed,
            responseEnded: reply.raw.writableEnded,
            replySent: reply.sent,
          });
        });
      }
    });
    app.addHook("onSend", async (request, reply, payload) => {
      if (request.id === disconnectedRequestId) {
        handledResponse({ statusCode: reply.statusCode, payload });
      }
      return payload;
    });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const { defaultSession } = fixture.app;
    assert.ok(defaultSession);
    const url = new URL(path, address).href;
    const options = {
      method: "PUT",
      headers: authenticatedHeaders(defaultSession, {
        host: new URL(publicOrigin).host,
        origin: publicOrigin,
        "content-type": "application/json",
      }),
      body: JSON.stringify(body),
    };
    const response = fetchLoopback(url, { ...options, signal: controller.signal });

    await lookupEntered;
    controller.abort();
    await assert.rejects(response, { name: "AbortError" });
    // Closing a completed request's response does not set IncomingMessage.aborted.
    assert.deepEqual(await responseClosed, {
      requestAborted: false,
      responseDestroyed: true,
      responseEnded: false,
      replySent: false,
    });
    releaseLookup();
    assert.equal(await identityResolved, fixture.administrator.id);
    const refused = await responseHandled;
    assert.equal(refused.statusCode, 503);
    assert.ok(typeof refused.payload === "string");
    assert.equal(record(record(JSON.parse(refused.payload)).error).code, "DEPENDENCY_UNAVAILABLE");
    assert.equal(writes.length, 0);

    // The same admitted, authorized PUT succeeds when its response remains connected.
    const connected = await fetchLoopback(url, options);
    assert.equal(connected.status, 200);
    const payload: unknown = await connected.json();
    assert.deepEqual(record(payload).data, {
      name: "USER.md",
      size: Buffer.byteLength(body.content, "utf8"),
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0]?.content, body.content);
    assert.equal(writes[0]?.signal.aborted, false);
  },
);

test("Agent workspace file read aborts provider access on real HTTP client disconnect", async (context) => {
  const { promise: readEntered, resolve: enteredRead } =
    Promise.withResolvers<ControllerWorkspaceFileReadRequest>();
  const { promise: readAborted, resolve: observedAbort } =
    Promise.withResolvers<ControllerWorkspaceFileReadRequest>();
  const reads: ControllerWorkspaceFileReadRequest[] = [];
  const workspaceFilesAccess: ControllerWorkspaceFilesAccess = {
    async read(read) {
      reads.push(read);
      enteredRead(read);
      if (read.signal.aborted) {
        observedAbort(read);
      } else {
        read.signal.addEventListener("abort", () => observedAbort(read), { once: true });
      }
      await readAborted;
      return { status: "ok", file: { name: read.filename, content: "late\n" } };
    },
    async write() {
      throw new Error("not used");
    },
  };
  const fixture = await createFixture({ workspaceFilesAccess });
  const namespace = await createNamespace(fixture, "Disconnect tenant");
  const { agent } = await createAgent(fixture, namespace, "Disconnect Agent");
  // Every app forwards to the running case's workspace file provider.
  const app = fixture.createApp(fixture.administrator, {}, createFastifyApp);
  context.after(async () => {
    await app.close();
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const controller = new AbortController();
  const { defaultSession } = fixture.app;
  assert.ok(defaultSession);
  const response = fetchLoopback(
    new URL(`/namespaces/${namespace.id}/agents/${agent.id}/workspace/files/USER.md`, address).href,
    {
      method: "GET",
      headers: authenticatedHeaders(defaultSession, {
        host: new URL(publicOrigin).host,
        origin: publicOrigin,
      }),
      signal: controller.signal,
    },
  );

  const read = await readEntered;
  assert.equal(read.signal.aborted, false);
  controller.abort();
  await assert.rejects(response, { name: "AbortError" });
  const abortedRead = await readAborted;
  assert.equal(abortedRead, read);
  assert.equal(read.signal.aborted, true);
  // The disconnect aborted the read, not the request deadline.
  const abortReason: unknown = read.signal.reason;
  assert.ok(abortReason instanceof Error);
  assert.match(abortReason.message, /disconnected/);
  assert.equal(reads.length, 1);
});
